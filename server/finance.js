// Shared finance invariants: payment references, partial balances, bank-account warnings and document status.
function normText(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function canonicalReference(value) {
  return String(value ?? "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]+/g, "");
}
function text(value, max = 160) {
  return String(value ?? "").trim().slice(0, max);
}
function paymentTotal(b) {
  const total = Number(b?.net || 0) + Number(b?.vat || 0);
  return Number.isFinite(total) ? total : 0;
}
function paymentEntries(b) {
  if (!b) return [];
  if (Array.isArray(b.payments) && b.payments.length) return b.payments.filter(Boolean);
  return b.payment && typeof b.payment === "object" ? [b.payment] : [];
}
function paidCents(b) {
  return paymentEntries(b).reduce((sum, p) => {
    const amount = Number(p?.amount ?? p?.actual ?? 0);
    return sum + (Number.isFinite(amount) && amount > 0 ? Math.round(amount) : 0);
  }, 0);
}
function balanceCents(b) {
  return Math.max(0, paymentTotal(b) - paidCents(b));
}
function paymentState(b) {
  if (!b || b.state === "Reversed") return b?.state || "Reversed";
  const total = paymentTotal(b);
  const paid = paidCents(b);
  if (paid <= 0) return b.paymentStatus || "Unpaid";
  if (paid < total) return "Partially paid";
  return "Paid";
}
function normalizePayments(b) {
  if (!b || typeof b !== "object") return b;
  if (!Array.isArray(b.payments)) {
    b.payments = b.payment && typeof b.payment === "object" ? [{ ...b.payment, amount: Number(b.payment.amount ?? b.payment.actual ?? 0) }] : [];
  }
  b.paidAmount = paidCents(b);
  b.balanceDue = balanceCents(b);
  return b;
}
function recordPayment(b, payment) {
  normalizePayments(b);
  const entry = {
    ...payment,
    id: (b.payments.at(-1)?.id || 0) + 1,
    amount: Math.round(Number(payment.amount ?? payment.actual ?? 0)),
    at: payment.at || new Date().toISOString(),
  };
  b.payments.push(entry);
  b.payment = entry; // compatibility for existing views/tests showing the latest payment
  const paid = paidCents(b);
  const total = paymentTotal(b);
  const legacyDifference = payment.difference !== undefined && Number(payment.difference) !== 0;
  if (paid > total && !legacyDifference) throw Error("Payment exceeds the purchase balance");
  b.paidAmount = paid;
  if (legacyDifference) {
    b.balanceDue = 0;
    if (["Recorded", "Unpaid", "Partially paid"].includes(b.state)) b.state = "Paid";
    b.paymentStatus = "Paid";
  } else {
    b.balanceDue = Math.max(0, total - paid);
    b.state = paid >= total ? (b.state === "Recorded" || b.state === "Unpaid" || b.state === "Partially paid" ? "Paid" : b.state) : "Partially paid";
    b.paymentStatus = paid >= total ? "Paid" : paid > 0 ? "Partially paid" : "Unpaid";
  }
  return entry;
}
function usedTransactions(s, { includeReviews = true } = {}) {
  const used = new Map();
  const add = (reference, owner) => {
    const key = canonicalReference(reference);
    if (key.length < 4) return;
    if (!used.has(key)) used.set(key, owner);
  };
  for (const b of s?.purchases || []) {
    if (!b || b.kind === "Asset") continue;
    for (const p of paymentEntries(b)) {
      add(p.reference, { kind: "purchase", purchaseId: b.id, purchaseRef: b.ref, supplier: b.supplier });
      for (const extra of Array.isArray(p.evidenceReferences) ? p.evidenceReferences : []) add(extra, { kind: "purchase", purchaseId: b.id, purchaseRef: b.ref, supplier: b.supplier });
    }
  }
  if (includeReviews) {
    for (const q of s?.purchaseReviews || []) {
      if (!q || q.state !== "Pending") continue;
      const draft = q.draft || {};
      const ref = q.payment?.reference || draft.paymentReference || q.checks?.reference || q.analysis?.reference;
      add(ref, { kind: "review", reviewId: q.id, purchaseId: q.purchaseId || null });
      for (const doc of q.documents || []) {
        if (doc?.kind !== "Transfer slip") continue;
        const slipRef = doc.result?.reference;
        add(slipRef, { kind: "review", reviewId: q.id, purchaseId: q.purchaseId || null });
      }
    }
  }
  return used;
}
function assertUniqueTransaction(s, reference, options = {}) {
  const key = canonicalReference(reference);
  if (!key || key.length < 4) return null;
  const used = usedTransactions(s, { includeReviews: options.includeReviews !== false });
  const owner = used.get(key);
  if (!owner) return null;
  if (options.purchaseId && owner.kind === "purchase" && Number(owner.purchaseId) === Number(options.purchaseId)) return null;
  if (options.reviewId && owner.kind === "review" && Number(owner.reviewId) === Number(options.reviewId)) return null;
  const where = owner.kind === "purchase" ? "purchase #" + owner.purchaseId : "submission #" + owner.reviewId;
  throw Error("Transaction ID already recorded ? Open " + where);
}
function bankAccountLabel(account) {
  const number = String(account?.number || "");
  const visible = number.length <= 4 ? number : "???? " + number.slice(-4);
  return [account?.bank, account?.holderName, visible].filter(Boolean).join(" ? ");
}
function maskedAccountMatch(a, b) {
  const rawA = String(a || "").replace(/[^0-9A-Za-z*xX]/g, "").toUpperCase();
  const rawB = String(b || "").replace(/[^0-9A-Za-z*xX]/g, "").toUpperCase();
  if (!rawA || !rawB) return false;
  const maskedA = /[*X]/.test(rawA);
  const maskedB = /[*X]/.test(rawB);
  if (!maskedA && !maskedB) return false;
  const split = (raw) => {
    const parts = raw.split(/[*X]+/).filter(Boolean);
    if (!/[*X]/.test(raw)) return { prefix: raw, suffix: raw, full: raw };
    return { prefix: parts[0] || "", suffix: parts.at(-1) || "", full: raw.replace(/[*X]+/g, "") };
  };
  const pa = split(rawA), pb = split(rawB);
  if (pa.full === pb.full && pa.full) return true;
  // Full vs masked: visible prefix/suffix must fit the full number.
  if (!maskedA && maskedB) {
    return (!pb.prefix || pa.full.startsWith(pb.prefix)) && (!pb.suffix || pa.full.endsWith(pb.suffix)) && pa.full.length >= (pb.prefix + pb.suffix).length;
  }
  if (maskedA && !maskedB) return maskedAccountMatch(rawB, rawA);
  return (!pa.prefix || !pb.prefix || pa.prefix.endsWith(pb.prefix) || pb.prefix.endsWith(pa.prefix))
    && (!pa.suffix || !pb.suffix || pa.suffix.endsWith(pb.suffix) || pb.suffix.endsWith(pa.suffix));
}
function nameTokens(value) {
  return normText(value).split(" ").filter(Boolean);
}
// Bank slips often print a shorter or slightly extended English name while the
// fiscal receipt or supplier record is in Amharic. A two-word name contained in
// the other is treated as the same person; other differences stay a warning.
function sameAccountName(a, b) {
  const left = normText(a), right = normText(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const l = nameTokens(left), r = nameTokens(right);
  const short = l.length <= r.length ? l : r;
  const long = l.length <= r.length ? r : l;
  return short.length >= 2 && short.every((part) => long.includes(part));
}
function bankAccountWarnings({ supplier, account, payment }) {
  const warnings = [];
  const receiver = text(payment?.receiverName || payment?.reading?.receiverName || payment?.reading?.receiver, 160);
  const holder = text(account?.holderName, 160);
  const supplierName = text(supplier?.name, 160);
  const names = [holder, supplierName, supplier?.nameEnglish, supplier?.morName].filter(Boolean);
  if (receiver && names.length && !names.some((name) => sameAccountName(name, receiver))) {
    warnings.push({ code: "receiver_name_mismatch", message: "Transaction receiver " + receiver + " differs from " + (holder ? "account holder " + holder : "supplier " + supplierName) + " (warning only)" });
  }
  if (holder && supplierName && normText(holder) !== normText(supplierName)) {
    warnings.push({ code: "account_holder_differs", message: "Account holder " + holder + " differs from supplier " + supplierName });
  }
  const accountNumber = String(account?.number || "");
  const receiverAccount = text(payment?.receiverAccount || payment?.reading?.receiverAccount, 80);
  if (receiverAccount) {
    const masked = /[*xX]/.test(receiverAccount) || /[*xX]/.test(accountNumber);
    if (masked && maskedAccountMatch(receiverAccount, accountNumber)) {
      warnings.push({ code: "masked_account_match", message: "Receiver account is masked; visible beginning/end matches selected account. Verify before paying." });
    } else if (!masked && receiverAccount.replace(/\D/g, "").slice(-6) !== accountNumber.replace(/\D/g, "").slice(-6)) {
      warnings.push({ code: "receiver_account_mismatch", message: "Receiver account differs from the selected supplier account" });
    }
  }
  return warnings;
}
function requiredDocuments(purchaseType, b) {
  const docs = b?.documents || [];
  const has = (kind) => docs.some((doc) => doc && doc.kind === kind);
  const out = [];
  const add = (key, label, ok) => out.push({ key, label, status: ok ? "Verified" : "Missing" });
  if (purchaseType === "Purchase voucher") {
    add("voucher", "Purchase voucher", has("Purchase document"));
    add("sellerIdFront", "Seller ID front", has("Seller ID front") || has("Seller ID"));
    add("sellerIdBack", "Seller ID back", has("Seller ID back") || has("Seller ID"));
  } else if (!["Undocumented purchase","Pending documents"].includes(purchaseType)) {
    add("receipt", "Fiscal receipt", has("Invoice") || has("Receipt"));
    add("buyerTin", "Buyer TIN", purchaseType === "Invoice" ? purchaseTypeValid(b) : true);
  }
  if(purchaseType==="Pending documents")add("classification","Purchase type",false);
  add("payment", "Payment evidence", Boolean(b?.slipStatus === "Bank slip attached" || has("Transfer slip") || paymentEntries(b).some((p) => p.amount > 0)));
  add("bankAccount", "Supplier bank account", Array.isArray(b?.supplierBankAccounts) ? b.supplierBankAccounts.length > 0 : true);
  return out;
}
function purchaseTypeValid(b) {
  return Boolean(b && b.buyerTin && b.companyTin && String(b.buyerTin) === String(b.companyTin));
}
function documentSummary(purchaseType, b) {
  const rows = requiredDocuments(purchaseType, b);
  const missing = rows.filter((r) => r.status === "Missing");
  return { rows, complete: missing.length === 0, missing };
}
module.exports = {
  normText,
  canonicalReference,
  paymentTotal,
  paymentEntries,
  paidCents,
  balanceCents,
  paymentState,
  normalizePayments,
  recordPayment,
  usedTransactions,
  assertUniqueTransaction,
  bankAccountLabel,
  maskedAccountMatch,
  sameAccountName,
  bankAccountWarnings,
  requiredDocuments,
  documentSummary,
  purchaseTypeValid,
};
