const { key, banks, inclusiveLineAmounts } = require("./purchase-reader");
const { normalizeDocumentKind } = require("./ocr");
const paymentQr = require("../desktop/ui/payment-qr");
const catalog = require("./mini-materials");
const units = require("./units");
const fifo = require("./fifo");
const financeRules = require("./finance");
const mor = require("./mor");
function check(ok, message) {
  if (!ok) throw Error(message);
}
// Bank fees, VAT rounding or OCR cutting a few birr: accept payment amounts
// within ETB 3.00 above or below the purchase total as a full settlement.
const PAYMENT_TOLERANCE = 300; // cents
const text = (v, n = 160) =>
  String(v ?? "")
    .trim()
    .slice(0, n);
const now = () => new Date().toISOString();
function identity(s, d, file) {
  const r = file?.result || {},
    seller = s.suppliers.find((x) => x.id === +d.supplierId);
  const tin = key(seller?.tin || d.tin || r.supplier?.tin);
  const supplierId = seller?.id || null;
  const ref = key(d.ref || r.reference || r.fs);
  return {
    tin,
    supplierId,
    ref,
    printed: key(r.reference),
    machine: key(r.machine),
    fs: key(r.fs),
    image: file?.hash,
    printedTin: key(r.supplier?.tin),
  };
}
function same(a, b) {
  if (a.image && a.image === b.image) return true;
  const sameSeller =
    (a.supplierId && a.supplierId === b.supplierId) ||
    [a.tin, a.printedTin].some((t) => t && (t === b.tin || t === b.printedTin));
  if (!sameSeller) return false;
  if (a.fs && a.fs === b.fs) return true;
  return [a.ref, a.printed].some(
    (r) =>
      r &&
      (r === b.ref || r === b.printed) &&
      !(
        r === a.fs &&
        r === b.fs &&
        a.machine &&
        b.machine &&
        a.machine !== b.machine
      ),
  );
}
function duplicate(s, id, skip) {
  const p = s.purchases.find(
    (b) =>
      b.id !== skip?.purchaseId &&
      (b.state !== "Reversed" || Boolean(id.fs || id.machine || (b.purchaseType && id.ref))) &&
      (b.documents?.some(
        (f) => id.image && f.hash === id.image && f.kind === "Invoice",
      ) ||
        same(id, b.invoiceKey || identity(s, b))),
  );
  if (p) return "purchase #" + p.id;
  const q = (s.purchaseReviews || []).find(
    (q) =>
      q !== skip &&
      q.state === "Pending" &&
      q.invoiceKey &&
      same(q.invoiceKey, id),
  );
  return q ? "submission #" + q.id : null;
}
function assertUnique(s, id, skip) {
  const found = duplicate(s, id, skip);
  check(!found, "Duplicate supplier reference · Open " + found);
}
function lines(s, rows) {
  return rows.map((row) => {
    const m = catalog.source(s, row.item);
    const p = row.pack ? m.packs?.find((p) => p.id === +row.pack) : null;
    check(!row.pack || p, "Check pack");
    const q = (Math.round(Number(row.qty) * 1000) * (p?.factor || 1000)) / 1000;
    const rate = units.buyingRate(m);
    check(
      q > 0 && Number.isSafeInteger(q) && rate.priceCents > 0,
      "Check quantity and saved buying price for " + m.name,
    );
    return {
      id: m.materialId,
      q,
      amount: units.amountAtPrice(q, rate.priceCents, rate.factor),
    };
  });
}
function totals(rows) {
  const out = new Map();
  for (const x of rows) out.set(x.id, (out.get(x.id) || 0) + x.q);
  return JSON.stringify([...out.entries()].sort((a, b) => a[0] - b[0]));
}
function doc(file, actor) {
  return {
    kind: file.kind,
    fileId: file.id,
    fileName: file.fileName,
    mime: file.mime,
    bytes: file.size,
    hash: file.hash,
    actor,
    at: now(),
  };
}
function attach(b, f) {
  b.documents ||= [];
  if (b.documents.some((x) => x.fileId === f.fileId)) return;
  check(b.documents.length < 20, "Maximum 20 documents");
  b.documents.push({ ...f, id: (b.documents.at(-1)?.id || 0) + 1 });
}
function summary(d) {
  return {
    supplierId:
      d.supplierId === "unknown" ? "unknown" : Number(d.supplierId) || null,
    address: text(d.address,240),
    phone: text(d.phone, 40),
    supplier: text(d.supplier),
    tin: text(d.tin, 30),
    supplierChoice: d.supplierChoice === "new" ? "new" : undefined,
    supplierCategory: d.supplierChoice === "new" ? text(d.supplierCategory,80) : undefined,
    supplierPrinted: text(d.supplierPrinted || d.supplier),
    bankAccounts: d.supplierChoice === "new" && Array.isArray(d.bankAccounts)
      ? d.bankAccounts.slice(0, 50).map((a) => ({
          bank: text(a.bank, 80),
          number: String(a.number || "").replace(/[ -]/g, ""),
          holderName: text(a.holderName || a.accountHolder || a.holder, 160),
        }))
      : undefined,
    morFsWarning: text(d.morFsWarning, 300) || undefined,
    mor: d.mor && typeof d.mor === "object" ? {
      status: text(d.mor.status, 30),
      tin: text(d.mor.tin, 20),
      name: text(d.mor.name, 200),
      nameAmharic: text(d.mor.nameAmharic, 200),
      taxAuthority: text(d.mor.taxAuthority, 120),
      taxCenter: text(d.mor.taxCenter, 120),
      region: text(d.mor.region, 120),
      fetchedAt: text(d.mor.fetchedAt, 40),
      source: text(d.mor.source, 240),
      orders: Array.isArray(d.mor.orders) ? d.mor.orders.slice(0, 50).map((o) => ({
        orderNumber: text(o.orderNumber ?? o.ORDER_NUMBER, 60),
        receiptType: text(o.receiptType ?? o.RECEIPT_TYPE, 80),
        fromTo: text(o.fromTo ?? o.FROM_TO, 80),
        pad: Number.isFinite(Number(o.pad ?? o.PAD)) ? Number(o.pad ?? o.PAD) : null,
        orderDate: text(o.orderDate ?? o.ORDER_DATE, 40),
        status: text(o.status ?? o.STATUS, 60),
      })) : [],
    } : undefined,
    priceDecision: d.priceDecision === "adopt" ? "adopt" : d.priceDecision === "keep" ? "keep" : undefined,
    undocumented: d.undocumented === true || d.invoice === "Undocumented purchase" || undefined,
    invoice: d.invoice,
    ref: text(d.ref),
    note: text(d.note, 700),
    receiptDate: text(d.receiptDate, 60),
    printedTotal: text(d.printedTotal, 30),
    receiptVersion: d.receiptVersion === 1 ? 1 : undefined,
    allocations: (d.allocations || []).slice(0, 100).map((r) => ({
      scanIndex: Number.isInteger(r.scanIndex) ? r.scanIndex : undefined,
      proposedMini: r.proposedMini ? {name:text(r.proposedMini.name,120), unit:text(r.proposedMini.unit,40),
        packTree:+r.proposedMini.packTree||null,buyingUnit:text(r.proposedMini.buyingUnit||r.proposedMini.unit,40),
        packFactor:Number(r.proposedMini.packFactor||1000),
        conversion:Number(r.proposedMini.conversion),confirmed:r.proposedMini.confirmed===true} : undefined,
      item: +r.item || null,
      pack: +r.pack || 0,
      qty: text(r.qty, 24),
      description: text(r.description),
      printedPrice: text(r.printedPrice, 30),
      printedUnit: text(r.printedUnit, 40),
      splits: (r.splits || []).map((x) => ({
        store: text(x.store),
        qty: x.qty == null ? undefined : text(x.qty, 24),
        pack: +x.pack || 0,
      })),
    })),
  };
}
function matches(s, r, d) {
  if (
    !r ||
    r.error ||
    r.needsReview ||
    !r.supplierId ||
    r.supplierId !== +d.supplierId ||
    key(r.ref) !== key(d.ref) ||
    d.allocations.length !== r.lines.length
  )
    return false;
  if (
    d.note ||
    d.receiptDate !== (r.dateRaw || "") ||
    !d.printedTotal ||
    Math.round(+d.printedTotal * 100) !== r.gross
  )
    return false;
  try {
    const a = lines(s, d.allocations),
      b = lines(s, r.lines);
    return a.every(
      (x, i) =>
        (d.receiptVersion ? d.allocations[i].scanIndex === i : true) &&
        x.id === b[i].id &&
        x.q === b[i].q &&
        x.amount === b[i].amount &&
        x.q > 0 &&
        Number(d.allocations[i].qty) === Number(r.lines[i].qty) &&
        d.allocations[i].pack === r.lines[i].pack &&
        !d.allocations[i].description &&
        !d.allocations[i].printedPrice &&
        !d.allocations[i].printedUnit,
    );
  } catch {
    return false;
  }
}
const PRICE_TOLERANCE_CENTS = 1000;
// Only server-owned scan data may supply a purchase amount. Keep the
// exact line value and quantity as a rate, including fractional pack costs.
function receiptPricing(s, scan, draft, reviewing) {
  const printed = scan?.lines || [];
  check(!scan.currency || scan.currency === "ETB", "Only ETB receipts are supported");
  const amounts = inclusiveLineAmounts(scan);
  const positional = !draft.receiptVersion || !draft.allocations.some(a => a.scanIndex != null);
  const seen = new Set();
  let mismatch = false;
  for (const [i, row] of draft.allocations.entries()) {
    const index = row.scanIndex ?? (positional && i < printed.length ? i : undefined);
    if (index != null) row.scanIndex = index;
    if (index == null) continue;
    const source = printed[index];
    check(source && !seen.has(index), "Check receipt line references");
    seen.add(index);
    const cents = source.receiptCents ?? amounts[index];
    if (!row.item || !Number.isSafeInteger(cents) || cents <= 0) continue;
    const material = catalog.source(s, row.item);
    const rate = units.buyingRate(material);
    if (!rate.priceCents) {
      mismatch = true;
      continue;
    }
    const [saved] = lines(s, [row]);
    const factor = material.packs?.find(p => p.id === row.pack)?.factor || 1000;
    const quantity = !require("./meat").meat(material) && source.qty > 0 ? source.qty : row.qty;
    const basis = Math.round(Number(quantity) * 1000) * factor / 1000;
    check(Number.isSafeInteger(basis) && basis > 0, "Check invoice quantity");
    const amount = units.amountAtPrice(saved.q, cents, basis);
    const savedUnitCents = (rate.priceCents * factor) / rate.factor;
    const printedUnitCents = Number(quantity) > 0 ? cents / Number(quantity) : null;
    const priceDifference =
      !Number.isFinite(printedUnitCents) ||
      !Number.isFinite(savedUnitCents) ||
      Math.abs(printedUnitCents - savedUnitCents) > PRICE_TOLERANCE_CENTS + 1e-9;
    row.receiptRate = {
      cents,
      basis,
      amount,
      saved: saved.amount,
      priceDifference,
      toleranceCents: PRICE_TOLERANCE_CENTS,
      savedUnitCents,
      printedUnitCents,
    };
    if (priceDifference) mismatch = true;
  }
  return mismatch;
}
function adjust(ctx, b, c) {
  const { s, d, movement, find, stockAccount, journal } = ctx;
  const reason = text(c.reason, 500);
  check(reason, "Give a correction reason");
  let changed = false;
  for (const [idx, value] of Object.entries(c.corrected || {})) {
    const original = b.allocations[+idx];
    check(
      original &&
        String(+idx) === idx &&
        /^\d+(\.\d{1,3})?$/.test(String(value)),
      "Check corrected quantity",
    );
    const m = find(s.stock, original.itemId);
    const qty = Math.round(+value * 1000);
    check(
      Number.isSafeInteger(qty) &&
        (m.allowDecimal !== false || qty % 1000 === 0),
      "Check corrected unit",
    );
    const delta = qty - (original.correctedQty ?? original.qty);
    if (!delta) continue;
    check(
      m.q + delta >= 0,
      "Stock moved. Reconcile " + m.name + " in " + m.store + " first.",
    );
    movement(m.id, delta, "Invoice correction · " + reason, b.ref);
    s.moves.at(-1).type = "Count";
    let cost;
    if (delta > 0) {
      cost = Math.round((delta * original.net) / original.qty);
      fifo.receive(s, m, delta, cost, "Invoice correction " + b.ref, d);
    } else cost = -fifo.consume(s, m, -delta).value;
    if (cost)
      journal("Invoice correction " + b.ref + " · " + reason, [
        [stockAccount(m.store), cost],
        [5060, -cost],
      ]);
    original.correctedQty = qty;
    changed = true;
  }
  check(changed, "Choose Keep quantity if there is no adjustment");
}
function checkSlip(s, file, invoiceHash, approval = false) {
  check(file.kind==="Transfer slip" && file.status!=="Reading","Finish reading the bank slip");
  if(!approval)check(file.result?.documentKind!=="Check payment receipt","Use the bank confirmation in the transfer slip slot");
  check(file.hash!==invoiceHash,"Upload the bank transfer slip separately");
  const used=x=>x.documents?.some(d=>d.kind==="Transfer slip" && d.hash===file.hash);
  check(!s.purchases.some(b=>b.state!=="Reversed" && used(b)) &&
    !s.purchaseReviews.some(q=>q.state==="Pending" && used(q)),"Transfer slip already submitted");
}
function slipIssues(slip, amount) {
  const issues=[];
  // Receiver/account-holder name differences (for example English bank name vs
  // Amharic receipt name) are recorded as payment warnings only. Admin and F&B
  // must still be able to confirm the purchase payment.
  const blocking=(slip?.warnings||[]).filter(w=>!/receiver|beneficiary|account\s*holder|payee|\bname\b/i.test(String(w||"")));
  if(!slip?.amount || slip.error || blocking.length)issues.push("Verify bank transfer slip");
  if(slip?.amount && Math.abs(slip.amount-amount)>PAYMENT_TOLERANCE)issues.push("Transfer amount differs");
  return issues;
}
function reviewEvent(q,user,action,reason="") {
  (q.history ||= []).push({actor:user,at:now(),action,revision:q.revision,reason:text(reason,500)});
}
function validateMor(s, draft, receipt) {
  if (draft.voucher || draft.undocumented) return;
  const seller = s.suppliers.find((x) => x.id === +draft.supplierId);
  const info = draft.mor || seller?.mor || null;
  // A failed or missing MOR lookup never blocks a purchase.
  if (info?.status !== "verified") return;
  const tin = mor.digits(draft.tin);
  check(mor.validTin(tin), "Seller TIN must be exactly 10 digits");
  if (info.tin) check(mor.digits(info.tin) === tin, "MOR response TIN differs from the seller TIN on the receipt");
  check(info.name, "MOR did not return a registered business name");
  if (!draft.supplierPrinted) draft.supplierPrinted = text(receipt?.supplier?.name || draft.supplier);
  draft.supplier = text(info.name);
  draft.morRegisteredName = text(info.name);
  const fsNumber = receipt?.fs || draft.ref || receipt?.reference || "";
  if (receipt?.fs) draft.ref = text(receipt.fs, 60);
  const fsCheck = mor.validateFsNumber(info, fsNumber);
  draft.morFsCheck = fsCheck;
  draft.morFsWarning = fsCheck.checked && !fsCheck.ok ? fsCheck.reason : "";
  // The MOR order list can be stale or show only current receipt books. Keep the check as a warning so valid printed invoices are not blocked.

}
function validateNewSupplierBank(s, draft) {
  if (draft.supplierChoice !== "new") return;
  const accounts = Array.isArray(draft.bankAccounts) ? draft.bankAccounts : [];
  if (!accounts.length) throw Error("Add at least one supplier bank account before submitting");
  for (const account of accounts) {
    const bank = text(account.bank, 80);
    const number = String(account.number || "").replace(/[ -]/g, "");
    check(bank && /^\+?\d{4,32}$/.test(number), "Check supplier account or wallet number");
    check(text(account.holderName, 160), "Enter the bank account holder name");
  }
}
function paymentAccount(supplier, payment) {
  const accounts = Array.isArray(supplier?.bankAccounts) ? supplier.bankAccounts : [];
  if (!accounts.length) return null;
  const bank = String(payment?.bank || "").toLowerCase();
  const receiver = String(payment?.receiverAccount || payment?.reading?.receiverAccount || "").replace(/\D/g, "");
  return accounts.find((a) => receiver && String(a.number || "").replace(/\D/g, "").endsWith(receiver.slice(-6)))
    || accounts.find((a) => bank && String(a.bank || "").toLowerCase() === bank)
    || accounts[0];
}
function applyPriceDecision(s, draft, decision) {
  if (decision !== "adopt") return;
  for (const a of draft?.allocations || []) {
    const rate = a.receiptRate;
    if (!rate || a.priceDifference === false || !a.item || !(Number(a.qty) > 0)) continue;
    const material = catalog.source(s, a.item);
    const perUnit = Math.round(Number(rate.cents) / Number(a.qty));
    if (!(perUnit > 0)) continue;
    const pack = (material.packs || []).find((p) => p.id === +a.pack);
    units.setBuyingPrice(s, material, perUnit, pack?.label || material.unit);
    try { require("./product-rules").syncDefinition(s, material); } catch {}
    a.priceDecision = "adopt";
    a.adoptedPriceCents = perUnit;
  }
  s.priceDecisionVersion = 1;
}
// A payment has already posted stock and the journal. Only enrich the existing bill.
function completeDocuments({s,c,role,user,find,files}) {
  check(["F&B","Finance & Accounting"].includes(role),"F&B or Finance & Accounting required");
  const b=find(s.purchases,c.purchaseId);
  check(b.purchaseType==="Pending documents" && b.state==="Paid","Choose a fully paid purchase awaiting documents");
  const type=c.purchaseType;
  check(["Invoice","Without invoice","Purchase voucher","Undocumented purchase"].includes(type),"Choose the purchase type");
  const voucher=type==="Purchase voucher", undocumented=type==="Undocumented purchase";
  const d=b.purchaseDetails;
  let file;
  if(!undocumented){
    check(c.fileId,"Attach the receipt or voucher");
    file=files.read(c.fileId,user,false);
    check(file.owner===user && file.kind===(voucher?"Purchase document":"Invoice") && file.status!=="Reading","Check the selected document");
    check(!b.documents.some(x=>x.hash===file.hash),"Use a separate receipt or voucher");
    const r=file.result||{};
    check(!["Transfer slip","Seller ID","Check payment receipt"].includes(normalizeDocumentKind(r.documentKind,r)),"Use a receipt or voucher");
    check(!r.gross || r.gross===b.net+b.vat,"Document total differs from the paid purchase");
    if(!voucher){
      check(normalizeDocumentKind(r.documentKind,r)!=="Purchase document","Choose Purchase voucher");
      const tin=mor.digits(b.tin||c.tin);
      check(mor.validTin(tin),"Enter the supplier TIN");
      check(!r.supplier?.tin || mor.digits(r.supplier.tin)===tin,"Receipt belongs to a different supplier");
      b.companyTin=mor.digits(s.settings.companyTin);
      b.buyerTin=mor.digits(r.buyerTin);
      check(type!=="Invoice" || (mor.validTin(b.companyTin) && b.buyerTin===b.companyTin),"Buyer TIN must match the company TIN for Invoice");
      Object.assign(d,{tin,buyerTin:b.buyerTin,companyTin:b.companyTin,mor:c.mor,ref:text(r.fs||r.reference||c.ref,120)});
      validateMor(s,d,r);
      b.tin=tin;
      b.morVerification=d.mor;
      b.invoiceReading=r;
      b.invoiceReference=d.ref;
      if(d.ref)b.ref=d.ref;
    }
    const id=voucher?{image:file.hash}:identity(s,{...d,supplierId:b.supplierId},file);
    assertUnique(s,id,{purchaseId:b.id});
    b.invoiceKey=id;
    b.invoiceAttachedAt=now();
    b.invoiceAttachedBy=user;
    b.receiptDate=d.receiptDate=text(r.dateRaw||c.receiptDate,60);
    attach(b,doc(file,user));
  }
  b.documentsCompletedBy=user;
  b.documentsCompletedAt=now();
  b.purchaseType=type;
  b.invoice=type==="Invoice"?"Invoice":"Non-invoice";
  b.invoiceStatus=undocumented?"No document":voucher?"Voucher attached":type==="Invoice"?"Invoice attached":"Receipt attached";
  Object.assign(d,{documentsPending:false,invoice:b.invoice,voucher,undocumented});
  b.documentStatus=financeRules.documentSummary(type,b);
  (b.edits ||= []).push({field:"purchaseType",original:"Pending documents",value:type,actor:user,at:now()});
  return {detail:"Classified purchase #"+b.id+" · "+type};
}
function prepare(ctx) {
  if(ctx.c.op==="completeDocuments")return completeDocuments(ctx);
  const { s, admin, user, c, find, add, files, writable, money } = ctx;
  const queue = (s.purchaseReviews ||= []);
  const review = c.op === "review" ? find(queue, c.reviewId) : null;
  if (review) {
    const shared=review.workflow===1;
    check(review.state==="Pending" && (admin || (shared && ctx.role==="F&B" && (!review.draft.tinMismatch || review.classification))),
      "Pending review and authorized admin or F&B reviewer required");
    if(shared){
      check(c.revision===review.revision,"Purchase changed. Refresh the inbox.");
      if(c.decision==="classify"){
        check(admin && review.draft.tinMismatch && !review.classification && ["Invoice","Non-invoice"].includes(c.invoice),
          "Admin must choose Invoice or Without invoice");
        review.classification=c.invoice;
        reviewEvent(review,user,"TIN approved",c.invoice);
        review.revision++;
        return {detail:"Approved buyer TIN exception #"+review.id};
      }
      if(c.decision==="return"){
        check(text(c.reason),"Enter the reason for correction");
        review.state="Returned";
        review.reason=text(c.reason,500);
        reviewEvent(review,user,"Returned",c.reason);
        return {detail:"Returned purchase #"+review.id};
      }
      check(!c.files?.length,"Submit documents separately");
    }
    if (c.decision === "reject") {
      check(admin || !review.draft?.tinMismatch,"Only Admin can decline a TIN mismatch");
      if (review.kind === "Bank slip")
        find(s.purchases, review.purchaseId).slipStatus="Bank slip pending";
      if (review.kind === "Attachment")
        find(s.purchases, review.purchaseId).invoiceStatus =
          "Invoice unattached";
      Object.assign(review, {
        state: "Rejected",
        reason: text(c.reason),
        reviewedBy: user,
        reviewedAt: now(),
      });
      if(shared)reviewEvent(review,user,"Declined",c.reason);
      return { detail: "Rejected " + review.kind + " #" + review.id };
    }
    check(c.decision === "approve", "Choose a review decision");
  }
  const shared=review?.workflow===1;
  const returned=c.op==="record" && c.returnId ? find(queue,c.returnId) : null;
  if(returned)check(returned.workflow===1 && returned.actor===user && returned.state==="Returned" &&
    returned.revision===c.revision,"Refresh the returned purchase");
  if (c.op === "edit") {
    const b = find(s.purchases, c.purchaseId ?? c.id);
    check(["Finance & Accounting", "Admin"].includes(ctx.role), "Finance & Accounting or Admin required");
    check(b.state !== "Reversed", "Reversed purchases cannot be edited");
    const changes = c.changes && typeof c.changes === "object" ? c.changes : {};
    const entries = [];
    const record = (field, oldValue, newValue) => {
      if (String(oldValue ?? "") === String(newValue ?? "")) return;
      entries.push({ field, original: oldValue ?? null, value: newValue ?? null, actor: user, at: now(), reason: text(c.reason, 300) });
    };
    if (changes.supplierId !== undefined && +changes.supplierId !== +b.supplierId) {
      const supplier = s.suppliers.find((x) => x.id === +changes.supplierId && x.active !== false);
      check(supplier && key(supplier.name) !== key("Unknown"), "Choose an active supplier");
      record("supplierId", b.supplierId, supplier.id);
      record("supplier", b.supplier, supplier.name);
      record("tin", b.tin || "", supplier.tin || "");
      b.supplierId = supplier.id;
      b.supplier = supplier.name;
      b.tin = supplier.tin || "";
    }
    if (changes.tin !== undefined) {
      const tin = String(changes.tin || "").replace(/[ -]/g, "").trim();
      check(!tin || /^\d{10}$/.test(tin), "Use the ten digit supplier TIN");
      record("tin", b.tin || "", tin);
      b.tin = tin;
    }
    if (changes.ref !== undefined) {
      const ref = text(changes.ref, 120);
      check(ref, "Enter the document reference");
      record("ref", b.ref || "", ref);
      b.ref = ref;
    }
    if (changes.receiptDate !== undefined) {
      record("receiptDate", b.receiptDate || "", text(changes.receiptDate, 60));
      b.receiptDate = text(changes.receiptDate, 60);
    }
    if (changes.note !== undefined) {
      record("note", b.purchaseDetails?.note || "", text(changes.note, 700));
      if (b.purchaseDetails) b.purchaseDetails.note = text(changes.note, 700);
      else b.note = text(changes.note, 700);
    }
    if (changes.purchaseType !== undefined) {
      check(b.purchaseType!=="Pending documents","Complete the purchase documents first");
      const type = text(changes.purchaseType, 40);
      check(["Invoice", "Without invoice", "Purchase voucher", "Undocumented purchase"].includes(type), "Choose a purchase type");
      const typeKey = type === "Without invoice" ? "Non-invoice" : type === "Purchase voucher" ? "Purchase voucher" : type === "Undocumented purchase" ? "Undocumented purchase" : "Invoice";
      if (type === "Invoice") {
        const companyTin = String(s.settings?.companyTin || "").replace(/[ -]/g, "");
        check(companyTin && String(b.buyerTin || b.purchaseDetails?.buyerTin || "").replace(/[ -]/g, "") === companyTin, "Buyer TIN must match the company TIN for Invoice");
      }
      if (type !== "Purchase voucher" && b.purchaseType === "Purchase voucher") check(b.tin || (b.supplier && s.suppliers.find((x) => x.id === +b.supplierId)?.tin), "Seller TIN is required for this purchase type");
      record("purchaseType", b.purchaseType || b.invoice || "", type);
      b.purchaseType = type;
      b.invoice = typeKey === "Invoice" || type === "Purchase voucher" ? "Invoice" : "Non-invoice";
      if (b.purchaseDetails) b.purchaseDetails.invoice = b.invoice;
    }
    if (!entries.length) throw Error("No changes to save");
    if (changes.supplierId !== undefined || changes.tin !== undefined || changes.ref !== undefined) {
      const updated = identity(s, { supplierId: b.supplierId, tin: b.tin, ref: b.ref }, null);
      if (updated.ref || updated.fs) assertUnique(s, updated, { purchaseId: b.id });
      else check(b.purchaseType === "Undocumented purchase", "Enter the document reference");
    }
    b.edits ||= [];
    b.edits.push(...entries);
    return { detail: "Updated purchase #" + b.id };
  }
  if (c.op === "payment") {
    const b = find(s.purchases, c.purchaseId);
    check(["Admin", "F&B"].includes(ctx.role), "Admin or F&B required");
    check(b.state !== "Reversed" && b.purchaseType, "Choose an active recorded purchase");
    financeRules.normalizePayments(b);
    const total = financeRules.paymentTotal(b);
    const paid = financeRules.paidCents(b);
    const balance = Math.max(0, total - paid);
    check(balance > 0, "Purchase is already paid");
    check(c.slipId, "Attach the payment screenshot");
    const file = files.read(c.slipId, user, admin);
    check(file.owner === user && file.kind === "Transfer slip" && file.status !== "Reading", "Check the payment screenshot");
    check(file.result?.documentKind !== "Check payment receipt", "Use the transfer slip slot");
    check(file.result?.documentKind !== "Purchase document", "Use a transfer screenshot, not the purchase voucher");
    check(file.hash !== b.documents?.find((x) => x.kind === "Invoice")?.hash, "Upload a separate payment screenshot");
    checkSlip(s, file, b.documents?.find((x) => x.kind === "Invoice")?.hash);
    let amount = c.amount !== undefined && c.amount !== null && c.amount !== "" ? money(c.amount) : Number(file.result?.amount || 0);
    check(Number.isSafeInteger(amount) && amount > 0, "Enter the payment amount");
    const slipAmount = Number(file.result?.amount || 0);
    if (Math.abs(amount - balance) <= PAYMENT_TOLERANCE) amount = balance;
    check(amount <= balance, "Payment exceeds the remaining balance of ETB " + (balance / 100).toFixed(2));
    const reference = text(file.result?.reference || c.paymentReference || c.reference, 100);
    check(reference, "Transaction reference is required");
    financeRules.assertUniqueTransaction(s, reference, { purchaseId: b.id });
    if (file.result?.amount && Math.abs(Number(file.result.amount) - amount) > PAYMENT_TOLERANCE) {
      check(text(c.reason, 300), "Give a reason for the payment difference");
    }
    const bankAmount = slipAmount || amount;
    const payment = {
      bank: text(file.result?.bank || c.bank, 60),
      reference,
      amount,
      actual: bankAmount,
      difference: bankAmount !== amount && Math.abs(bankAmount - amount) <= PAYMENT_TOLERANCE ? bankAmount - amount : 0,
      reading: file.result || null,
      evidenceId: file.id,
      transactionDate: text(file.result?.transactionDate, 60) || null,
      senderName: text(file.result?.senderName, 160) || null,
      receiverName: text(file.result?.receiverName, 160) || null,
      receiverAccount: text(file.result?.receiverAccount, 80) || null,
      partial: amount < balance,
      warnings: [],
    };
    const supplier = s.suppliers.find((x) => x.id === +b.supplierId);
    const account = paymentAccount(supplier, payment);
    payment.warnings = financeRules.bankAccountWarnings({ supplier, account, payment });
    attach(b, doc(file, user));
    const entry = financeRules.recordPayment(b, payment);
    b.slipStatus = "Bank slip attached";
    b.documentChecks = { ...(b.documentChecks || {}), actual: (paid + amount), purchase: total, remaining: balance - amount, warnings: payment.warnings };
    return { detail: (amount < balance ? "Recorded partial payment ETB " : "Confirmed payment ETB ") + (amount / 100).toFixed(2) + " for purchase #" + b.id };
  }
  if(c.op==="voucherId"){
    const b=find(s.purchases,c.purchaseId);
    if(b.documentsCompletedAt)check(ctx.role==="Finance & Accounting","Finance & Accounting required");
    check((admin || ["F&B","Finance & Accounting","Purchaser"].includes(ctx.role) || b.requestedBy===user) &&
      b.purchaseType==="Purchase voucher" && b.state!=="Reversed","Choose an active voucher");
    const image=files.read(c.fileId,user,admin);
    check(image.owner===user && ["Seller ID front","Seller ID back"].includes(image.kind) &&
      image.status!=="Reading" && !b.documents.some(x=>x.kind===image.kind || x.hash===image.hash),
      "Upload a separate missing side of the seller ID");
    attach(b,doc(image,user));
    b.documentStatus=financeRules.documentSummary(b.purchaseType,b);
    return {detail:"Attached "+image.kind+" to voucher #"+b.id};
  }
  if(c.op==="checkReceipt"){
    const b=find(s.purchases,c.purchaseId);
    check(ctx.role==="Finance & Accounting" && b.purchaseType && b.state!=="Reversed" &&
      b.checkStatus==="Pending","Finance & Accounting and a pending check receipt are required");
    const file=files.read(c.checkId,user,admin);
    check(file.owner===user && file.kind==="Check payment receipt" && file.status!=="Reading","Upload the check payment receipt");
    check(file.result?.documentKind!=="Transfer slip","Use the separate paper check payment receipt");
    check(!b.documents.some(x=>x.hash===file.hash),"Use a separate check payment receipt");
    attach(b,doc(file,user));
    b.checkStatus="Attached";
    return {detail:"Attached check payment receipt #"+b.id};
  }
  if (c.op==="slip" || review?.kind==="Bank slip") {
    const b=find(s.purchases,review?.purchaseId || c.purchaseId);
    if(b.purchaseType && !review)check(ctx.role==="Finance & Accounting","Finance & Accounting required");
    check(b.state!=="Reversed" && (b.invoiceAttachedAt || b.purchaseType) &&
      b.slipStatus===(review?"Bank slip in review":"Bank slip pending"),"No pending bank slip");
    if(!admin && !b.purchaseType)for(const row of b.allocations)writable(row.store);
    const amount=b.net+(b.vat||0);
    let evidence=review?.documents[0], checks=review?.checks;
    if(!review){
      check(c.slipId,"Upload bank slip");
      const file=files.read(c.slipId,user,admin);
      check(file.owner===user,"Upload bank slip");
      check(!b.documents.some(x=>x.hash===file.hash),"Upload a separate bank transfer slip");
      checkSlip(s,file,b.documents.find(x=>x.kind==="Invoice")?.hash);
      evidence=doc(file,user);
      const issues=slipIssues(file.result,amount);
      checks={actual:file.result?.amount,purchase:amount,issues};
      if(issues.length){
        add(queue,{kind:"Bank slip",state:"Pending",purchaseId:b.id,amount,checks,
          documents:[evidence],requestRole:ctx.role,draft:{supplier:b.supplier,supplierId:b.supplierId}});
        b.slipStatus="Bank slip in review";
        return {detail:"Bank slip submitted for review #"+b.id};
      }
    }
    attach(b,evidence);
    b.slipStatus="Bank slip attached";
    b.documentChecks={...b.documentChecks,slipPending:false,slip:checks};
    if(review)Object.assign(review,{state:"Approved",reviewedBy:user,reviewedAt:now()});
    return {detail:"Attached bank slip #"+b.id};
  }
  const kind =
    review?.kind ||
    { request: "Request", late: "Attachment", record: "Purchase" }[c.op];
  check(
    ["Request", "Attachment", "Purchase"].includes(kind),
    "Unknown purchase operation",
  );
  if (review?.kind === "Request" && c.invoiceId)
    throw Error("Attach the invoice after posting payment");
  const id = review ? review.invoiceId : c.invoiceId;
  const f = id ? files.read(id, user, admin || shared) : null;
  check(
    !f || (f.kind === "Invoice" && f.status !== "Reading"),
    "Finish reading the invoice first",
  );
  const modern=kind==="Purchase" && (review ? review.draft.evidenceVersion===2 : c.evidenceVersion===2);
  const voucher=modern && (review ? review.draft.voucher : c.invoice==="Purchase voucher");
  const deferred=modern && (review ? review.draft.documentsPending===true : c.invoice==="Pending documents");
  if(deferred && !review)check(!id && !c.documentId && !c.files?.length && !c.frontId && !c.backId,"Submit documents after payment");
  const undocumented=modern && (review ? review.draft.undocumented===true : c.invoice==="Undocumented purchase");
  const manual=undocumented || deferred;
  const proof = {};
  let confirmedReference;
  if(kind==="Purchase" && !review && (modern || c.evidenceVersion===1)){
    const loadProof=(id,kind)=>{
      check(id,"Upload "+kind);
      const file=files.read(id,user,admin);
      check(file.owner===user && file.kind===kind && file.status!=="Reading","Check "+kind);
      return file;
    };
    if(modern && voucher)check(!f && c.documentId,"Upload the purchase voucher");
    if(modern && undocumented)check(!f,"Do not attach a receipt to an undocumented purchase");
    if(modern && c.checkId){
      check(ctx.role==="Finance & Accounting","Finance & Accounting required");
      proof.check=loadProof(c.checkId,"Check payment receipt");
      check(proof.check.result?.documentKind!=="Transfer slip","Use the separate paper check payment receipt");
    }
    if(modern && c.slipId)check(ctx.role==="Finance & Accounting","Finance & Accounting required");
    if(voucher && c.slipId){
      proof.slip=loadProof(c.slipId,"Transfer slip");
      checkSlip(s,proof.slip);
    }
    if(modern ? (!voucher && !manual) : c.invoice==="Invoice"){
      check(f && f.owner===user,"Upload the receipt");
      if(c.slipId){
        proof.slip=loadProof(c.slipId,"Transfer slip");
        checkSlip(s,proof.slip,f.hash);
      }
    }else if(!manual){
      if(!modern || c.frontId)proof.front=loadProof(c.frontId,"Seller ID front");
      if(!modern || c.backId)proof.back=loadProof(c.backId,"Seller ID back");
      check(!proof.front || !proof.back || proof.front.hash!==proof.back.hash,"Upload both different sides of the ID");
      if(c.documentId)proof.document=loadProof(c.documentId,"Purchase document");
    }
  }
  if(shared){
    check(c.slipId,"Attach the payment screenshot");
    const slip=files.read(c.slipId,user,admin);
    check(slip.owner===user && !review.documents.some(x=>x.hash===slip.hash),"Upload separate payment evidence");
    checkSlip(s,slip,f?.hash,true);
    const reference=text(c.paymentReference,100) || text(slip.result?.reference || c.payment?.reference,100);
    confirmedReference=reference;
    if(reference)check(!s.purchases.some(b=>b.state!=="Reversed" &&
      key(b.payment?.reference)===key(reference)),"Payment reference already recorded");
    proof.slip=slip;
  }
  if(modern && !review){
    check(!proof.slip && !proof.check,"Attach payment evidence from the inbox");
    const images=[f,...Object.values(proof)].filter(Boolean).map(x=>x.hash);
    check(new Set(images).size===images.length,"Each document needs a separate image");
  }
  const r = review?.analysis || f?.result || proof.document?.result;
  const more = (c.files || []).map((x) => files.read(x, user, admin));
  check(
    more.length <= 18 &&
      more.every((x) => ["Other","Withholding","Other payment"].includes(x.kind)),
    "Check additional documents",
  );
  const docs = [...(review?.documents || []), ...more.map((x) => doc(x, user))];
  for(const file of Object.values(proof))docs.push(doc(file,user));
  check(docs.length+(f?1:0)+((review?.checks?.slipPending || (c.evidenceVersion===1 && f && !proof.slip && !review && kind==="Purchase"))?1:0)<=20,"Maximum 20 documents");
  if(modern)check(docs.length+Number(!!f)+["Transfer slip","Check payment receipt",...(voucher?["Seller ID front","Seller ID back"]:[])].filter(k=>!docs.some(x=>x.kind===k)).length<=20,"Leave room for payment documents");
  const finish = (b, reason = "") => {
    if (review)
      Object.assign(review, {
        state: "Approved",
        purchaseId: b.id,
        reviewedBy: user,
        reviewedAt: now(),
        reason: text(reason, 500),
      });
    for (const x of docs) attach(b, x);
  };
  if (kind === "Attachment") {
    const b = find(s.purchases, review?.purchaseId || c.purchaseId);
    check(
      !b.purchaseType && b.kind !== "Asset" && b.state !== "Reversed" && !b.invoiceAttachedAt && f,
      "Choose a purchase without an attached invoice",
    );
    if (!admin) for (const row of b.allocations) writable(row.store);
    check(
      !queue.some(
        (q) =>
          q !== review &&
          q.kind === "Attachment" &&
          q.purchaseId === b.id &&
          q.state === "Pending",
      ),
      "An invoice is already in review for this purchase",
    );
    const reference = text(c.ref || r?.ref);
    const invoiceKey = identity(
      s,
      { supplierId: b.supplierId, tin: b.tin, ref: reference },
      f,
    );
    const conflict = duplicate(s, invoiceKey, review || { purchaseId: b.id });
    let match = false;
    if (
      !r?.needsReview &&
      r?.supplierId &&
      r.supplierId === b.supplierId &&
      r.gross === b.net + b.vat &&
      key(r.ref) === key(reference)
    ) {
      try {
        match =
          totals(lines(s, r.lines)) ===
          totals(
            b.allocations.map((x) => ({
              id: find(s.stock, x.itemId).materialId,
              q: x.qty,
            })),
          );
      } catch {}
    }
    if (
      !review &&
      (!match ||
        conflict ||
        (b.invoice === "Invoice" && key(b.ref) !== key(reference)))
    ) {
      add(queue, {
        kind,
        purchaseId: b.id,
        invoiceKey,
        invoiceId: f.id,
        analysis: r,
        documents: docs,
        state: "Pending",
        conflict,
        reason: text(c.note, 500),
        ref: reference,
      });
      b.invoiceStatus = "Invoice unattached · Admin review pending";
      return { detail: "Review attachment " + b.ref };
    }
    check(!conflict, "Duplicate supplier reference · Open " + conflict);

    if (review && c.corrected) adjust(ctx, b, c);
    if (review) review.corrected = c.corrected || null;
    attach(b, doc(f, f.owner));
    const attachmentNote = text(c.note || review?.reason, 500);
    finish(b, c.reason);
    Object.assign(b, {
      invoiceKey,
      invoiceReference: reference,
      invoiceStatus: "Invoice attached",
      invoiceAttachedAt: now(),
      invoiceAttachedBy: user,
      invoiceNote: attachmentNote,
    });
    return { detail: "Attached invoice to " + b.ref };
  }
  const input = shared || (kind === "Request" && review) ? review.draft : c;
  check(
    Array.isArray(input.allocations) &&
      input.allocations.length > 0 &&
      input.allocations.length <= 100,
    "Add up to 100 materials",
  );
  const draft = summary(input);
  if(deferred){
    delete draft.mor;
    draft.ref="";
    draft.supplierPrinted="";
  }
  if (shared && !deferred && c.mor) draft.mor = summary({ mor: c.mor }).mor;
  if(draft.supplierChoice==="new")draft.supplierCategory=require("./supplier-categories").selected(s,draft.supplierCategory);
  if(ctx.role==="F&B" && !modern)check(draft.supplierChoice!=="new" && draft.supplierId,"Choose an existing supplier");
  if (kind === "Request") draft.invoice = "Non-invoice";
  if(modern){
    const digits=value=>String(value||"").trim().replace(/[ -]/g,"");
    const companyTin=digits(s.settings.companyTin);
    if(shared && !voucher && !deferred)check(companyTin===review.draft.companyTin,"Company TIN changed. Return for correction.");
    const buyerTin=digits(r?.buyerTin);
    const readable=/^\d{10}$/.test(buyerTin);
    if(!voucher && !manual)check(companyTin,"Enter the company TIN in Settings first");
    if(!review && !voucher && !manual)check(!["Purchase document","Seller ID","Transfer slip","Check payment receipt"].includes(normalizeDocumentKind(r?.documentKind,r)),"Check the receipt image and document type");
    const mismatch=!voucher && !manual && readable && buyerTin!==companyTin;
    Object.assign(draft,{documentsPending:deferred||undefined,evidenceVersion:2,companyTin,buyerTin,voucher,undocumented:undocumented||undefined,tinMismatch:mismatch});
    if(review && mismatch)check(["Invoice","Non-invoice"].includes(review.classification||c.invoice),"Choose Invoice or Without invoice");
    draft.invoice=manual ? "Non-invoice" : review && mismatch ? (review.classification||c.invoice) : !voucher && readable ? "Invoice" : "Non-invoice";
    if (!voucher && !manual) {
      check(f, "Upload the receipt");
      if (modern && !review) check(!r?.lines?.some(l => !l.description), "Unreadable product line. Retake the receipt in clear light.");
      const seller = s.suppliers.find(x => x.id === draft.supplierId && x.active !== false);
      check(/^\d{10}$/.test(digits(draft.tin || seller?.tin)), "Seller TIN is required for Invoice and Without invoice purchases");
      if (draft.supplierChoice === "new") {
        validateMor(s, draft, r);
        check(draft.supplier && key(draft.supplier) !== key("Unknown") && /^\d{10}$/.test(digits(draft.tin)), "Check the new supplier name and TIN");
        const exists = s.suppliers.find(x => x.tin === digits(draft.tin) || (!draft.tin && key(x.name) === key(draft.supplier)));
        if (exists) {
          check(exists.active !== false && (key(exists.name) === key(draft.supplier) || key(exists.morName || exists.name) === key(draft.supplier)), "Supplier already exists. Select the registered supplier.");
          draft.supplierId = exists.id;
          draft.tin = exists.tin || draft.tin;
          draft.mor = draft.mor || exists.mor;
          draft.supplier = exists.name;
          delete draft.supplierChoice;
          delete draft.bankAccounts;
          validateMor(s, { ...draft, supplierId: exists.id }, r);
        } else {
          validateNewSupplierBank(s, draft);
        }
      } else {
        check(seller && key(seller.name) !== key("Unknown"), "Choose a supplier or confirm a new supplier");
        draft.tin = seller.tin || draft.tin;
        draft.mor = draft.mor || seller.mor;
        draft.supplier = seller.name;
        validateMor(s, draft, r);
      }
    } else if (voucher) {
      if (!draft.supplierId && !draft.supplierChoice) draft.supplierId = "unknown";
      else if (draft.supplierChoice === "new") {
        check(draft.supplier && key(draft.supplier) !== key("Unknown"), "Check the new supplier name");
        validateNewSupplierBank(s, draft);
      } else if (draft.supplierId !== "unknown") {
        const seller = s.suppliers.find(x => x.id === draft.supplierId && x.active !== false);
        check(seller && key(seller.name) !== key("Unknown"), "Choose a supplier or confirm a new supplier");
        draft.supplier = seller.name;
        draft.tin = seller.tin || draft.tin;
      }
    } else if (manual) {
      if (draft.supplierChoice === "new") {
        if(deferred){
          check(!draft.tin || mor.validTin(draft.tin),"Use the ten digit supplier TIN");
          check(!s.suppliers.some(x=>draft.tin ? x.tin===draft.tin : key(x.name)===key(draft.supplier)),"Supplier already exists. Choose the registered supplier.");
        }
        check(draft.supplier && key(draft.supplier) !== key("Unknown"), "Check the new supplier name");
        validateNewSupplierBank(s, draft);
      } else {
        const seller = s.suppliers.find(x => x.id === draft.supplierId && x.active !== false);
        check(seller && key(seller.name) !== key("Unknown"), "Choose a supplier or confirm a new supplier");
        check((seller.bankAccounts || []).length > 0, "Supplier bank account details are required for payment");
        draft.supplier = seller.name;
        draft.tin = seller.tin || draft.tin;
      }
    }
  }
  const invoice = draft.invoice === "Invoice";
  check(invoice || draft.invoice === "Non-invoice", "Choose document type");
  check(modern || invoice || !id, "Invoice image belongs to invoice purchases");
  if (invoice && (!admin || (draft.receiptVersion && !review))) check(f, "An invoice photo is required");
  const invoiceKey = invoice || (modern && f) ? identity(s, draft, f) :
    voucher ? {image:docs.find(x=>x.kind==="Purchase document")?.hash} : null;
  if (invoiceKey) assertUnique(s, invoiceKey, review);
  if (!draft.tinMismatch && review?.kind === "Purchase" && review.draft.invoice === "Invoice")
    check(invoice, "Retain the invoice during approval");
  if(modern)check(draft.allocations.every(a=>a.item),"Choose a main material for each product");
  const pricingState=modern && !review ? {...s,miniMaterials:[...(s.miniMaterials||[])]} : s;
  const originalItems=draft.allocations.map(a=>a.item);
  for (const a of draft.allocations) {
    if(modern && a.item){
      const selected=catalog.source(s,a.item);
      check(!selected.supplierId || selected.supplierId===draft.supplierId,"Choose the selected supplier’s mini material");
    }
    if(a.proposedMini){
      check(modern && a.proposedMini.confirmed && !a.pack && a.item,"Confirm the new mini material conversion");
      const m=catalog.source(s,a.item), proposal=a.proposedMini;
      check(!m.parentId && !require("./meat").meat(m),"Choose a main material");
      const existing=catalog.list(pricingState).find(x=>units.norm(x.name)===units.norm(proposal.name) &&
        (x.supplierId||null)===(draft.supplierId||null));
      if(existing){
        check(existing.parentId===m.materialId && existing.conversion===proposal.conversion && existing.unit===proposal.unit && (existing.packTree||null)===proposal.packTree,"Mini material changed. Check the saved conversion.");
        a.item=existing.id;
      }else{
        const price=units.buyingRate(m);
        const cents=r?.lines?.[a.scanIndex]?.receiptCents;
        catalog.save(pricingState,{...proposal,materialId:m.materialId,allowDecimal:true,supplierId:draft.supplierId,
          buyingPrice:(Math.max(1,Math.round(cents ? cents/Number(a.qty) : price.priceCents*proposal.packFactor/price.factor*proposal.conversion))/100).toFixed(2)},money);
        a.item=pricingState.miniMaterials.at(-1).id;
      }
      const mini=catalog.source(pricingState,a.item);
      const pack=mini.packs.find(p=>p.label===proposal.buyingUnit);
      check((pack || proposal.buyingUnit===mini.unit) && (pack?.factor||1000)===proposal.packFactor,
        "Pack hierarchy changed. Check the receipt unit and conversion.");
      a.pack=pack?.id||0;
      if(a.splits.length>1 && a.pack){
        for(const part of a.splits){
          check(!part.pack,"Split the receipt in the selected receipt unit");
          part.pack=a.pack;
        }
      }
    }
    check(a.splits.length, "Choose a receiving inventory");
    for (const part of a.splits) writable(part.store);
    if (a.item) {
      const m = catalog.source(pricingState, a.item);
      if(require("./meat").meat(m))check(+a.qty>0&&!a.pack&&a.splits.length===1&&a.splits[0].store==="Butcher","Enter actual meat weight in kg for Butcher");
      if (m.store) writable(m.store);
    } else check(a.description, "Describe the unlisted material");
  }
  if (!review && kind === "Request")
    check(
      draft.allocations.every((a) => a.item && Number(a.qty) > 0),
      "Complete all request lines",
    );
  const finance = ctx.role === "Finance & Accounting";
  const directManual = draft.receiptVersion && finance && !invoice;
  const priceDifference = r?.lines && receiptPricing(pricingState, r, draft, review);
  for(const a of draft.allocations)if(a.item && +a.item<=-1000000000)catalog.convert(pricingState,a);
  if (draft.receiptVersion && !review && kind === "Purchase" && invoice && r?.lines?.length) {
    check(draft.allocations.some(row => row.scanIndex != null), "Keep a receipt line or scan again");
  }
  let pending = !review && (modern || kind === "Request" || priceDifference || draft.tinMismatch ||
    (!admin && !directManual && (!invoice || !matches(s, r, draft))));
  let amount;
  try {
    amount = lines(pricingState, draft.allocations).reduce((n, l, i) => n + (draft.allocations[i].receiptRate?.amount ?? l.amount), 0);
  } catch (e) {
    if (modern || !pending || kind === "Request") throw e;
  }
  let checks=review?.checks;
  let priceDecision=null;
  let partialAmount=null;
  if(shared){
    check(amount===review.amount,"Prices changed. Return for correction.");
    priceDecision=["keep","adopt"].includes(c.priceDecision)?c.priceDecision:["keep","adopt"].includes(c.payment?.priceDecision)?c.payment.priceDecision:null;
    if(review.priceDifference)check(priceDecision,"Choose to keep the saved buying price or adopt the receipt price");
    if(priceDecision)draft.priceDecision=priceDecision;
    const explicitPartial=c.partial===true||c.payment?.partial===true;
    const explicitAmount=c.payment?.amount!==undefined&&c.payment?.amount!==""?money(c.payment.amount):null;
    const slipAmount=Number(proof.slip.result?.amount||0);
    if(explicitPartial||(explicitAmount!==null&&amount-explicitAmount>PAYMENT_TOLERANCE)){
      const requested=explicitAmount??slipAmount;
      check(requested>0&&requested<=amount,"Enter a partial payment up to the purchase total");
      partialAmount=requested;
    }else if(explicitAmount!==null&&Math.abs(explicitAmount-amount)>PAYMENT_TOLERANCE){
      check(false,"Payment amount differs from purchase");
    }
    const recordedSlipAmount=partialAmount??(slipAmount && Math.abs(slipAmount-amount)<=PAYMENT_TOLERANCE ? slipAmount : amount);
    checks={...checks,actual:recordedSlipAmount,purchase:amount,remaining:partialAmount?amount-partialAmount:0,slipPending:false};
  }
  if(kind==="Purchase" && !review && (modern || c.evidenceVersion===1)){
    const issues=[];
    if(draft.tinMismatch)issues.push("Buyer TIN "+draft.buyerTin+" differs from company TIN "+draft.companyTin);
    if(r?.error)issues.push("Document could not be read");
    if(invoice || modern){
      if(voucher)for(const file of [proof.front,proof.back].filter(Boolean))if(!file.result?.verified)issues.push("Verify "+file.kind);
      const slip=proof.slip?.result;
      const actual=slip?.amount;
      if(proof.slip)issues.push(...slipIssues(slip,amount));
      if(r?.gross && r.gross!==amount)issues.push("Invoice total differs from purchase");
      checks={actual,purchase:amount,printed:r?.gross,issues,slipPending:!proof.slip};
    }else{
      for(const file of [proof.front,proof.back])
        if(!file.result?.verified)issues.push("Verify "+file.kind);
      checks={issues};
    }
    if(issues.length)pending=true;
  }
  if (pending) {
    if (kind === "Request") {
      check(
        s.suppliers.some(
          (x) => x.id === +draft.supplierId && x.active !== false,
        ),
        "Select a registered supplier",
      );
      draft.requested = money(c.requested);
    }
    if(modern)draft.allocations.forEach((a,i)=>{
      const m=catalog.source(pricingState,a.item);
      if(m.parentId){
        a.conversion=m.conversion;
        a.savedPackFactor=m.packs?.find(p=>p.id===a.pack)?.factor||1000;
      }
      if(a.proposedMini){
        a.pack=0;
        for(const part of a.splits)part.pack=0;
      }
      a.item=originalItems[i];
    });
    const entry = {
      ...(modern?{workflow:1,revision:(returned?.revision||0)+1}:{}),
      kind,
      state: "Pending",
      draft,
      amount,
      invoiceId: f?.id,
      invoiceKey,
      analysis: r,
      documents: docs,
      checks,priceDifference: !!priceDifference,
      requestRole: ctx.role,
    };
    if(returned){
      (returned.previousSubmissions ||= []).push({revision:returned.revision,draft:returned.draft,invoiceId:returned.invoiceId,documents:returned.documents});
    }
    const rec=returned ? Object.assign(returned,entry,{reason:"",classification:null}) : add(queue,entry);
    if(modern)reviewEvent(rec,user,returned?"Resubmitted":"Submitted");
    return { detail: kind + " submitted #" + rec.id };
  }
  if(!modern)check(!invoice || key(draft.ref), "Confirm invoice reference");
  let payment = shared ? (() => {
    const paidAmount=partialAmount??amount;
    const slip=proof.slip.result||{};
    const slipAmount=Number(slip.amount||0);
    // Keep the reader's original result as evidence, separate from the confirmed payment.
    const bankAmount=checks.actual;
    const reference=confirmedReference;
    if(reference)financeRules.assertUniqueTransaction(s,reference,{purchaseId:review.purchaseId,reviewId:review.id});
    const candidate={reference,bank:text(slip.bank||c.payment?.bank,60),amount:paidAmount,actual:bankAmount,
      difference:partialAmount===null&&bankAmount!==paidAmount&&Math.abs(bankAmount-paidAmount)<=PAYMENT_TOLERANCE?bankAmount-paidAmount:0,
      reading:slip,evidenceId:proof.slip.id,partial:paidAmount<amount,
      transactionDate:text(slip.transactionDate,60)||null,
      senderName:text(slip.senderName,160)||null,receiverName:text(slip.receiverName,160)||null,
      receiverAccount:text(slip.receiverAccount,80)||null,warnings:[]};
    const supplier=s.suppliers.find(x=>x.id===+draft.supplierId) || (draft.supplierChoice==="new"?{name:draft.supplier,bankAccounts:draft.bankAccounts}:null);
    const account=c.accountId?s.suppliers.flatMap(x=>x.bankAccounts||[]).find(a=>+a.id===+c.accountId):paymentAccount(supplier,candidate);
    candidate.warnings=financeRules.bankAccountWarnings({supplier,account,payment:candidate});
    const warn=(code,message)=>candidate.warnings.push({code,message});
    if(slip.error)warn("receipt_error",slip.error);
    for(const message of slip.warnings||[])warn("receipt_warning",message);
    if(slip.documentKind && slip.documentKind!=="Transfer slip")warn("receipt_kind","Detected: "+slip.documentKind);
    if(slip.status && !/^completed$/i.test(slip.status))warn("receipt_status","Payment status on image: "+slip.status);
    if(!slipAmount)warn("receipt_amount","Amount unreadable");
    else if(slipAmount!==paidAmount)warn("receipt_amount","Image shows ETB "+(slipAmount/100).toFixed(2)+". Confirmed ETB "+(paidAmount/100).toFixed(2)+".");
    if(!slip.reference)warn("receipt_reference","Transfer reference unreadable");
    else if(key(reference)!==key(slip.reference))warn("receipt_reference","Reference on image: "+slip.reference);
    return candidate;
  })() : null;
  if(shared)reviewEvent(review,user,"Payment confirmed");
  if (kind === "Request") {
    const p = c.payment || {};
    const evidence = p.fileId ? files.read(p.fileId, user, true) : null;
    if (evidence) {
      check(
        evidence.kind === "Payment" && evidence.status !== "Reading",
        "Check payment proof",
      );
      docs.push(doc(evidence, user));
    }
    const actual = money(p.amount);
    const reference = text(p.reference, 100),
      bank = text(p.bank);
    check(
      banks.includes(bank) && key(reference),
      "Select bank and enter the payment reference",
    );
    financeRules.assertUniqueTransaction(s, reference, { reviewId: review?.id });
    const reason = text(p.reason, 500);
    check(
      Math.abs(actual - amount) <= PAYMENT_TOLERANCE || reason,
      "Give a reason for the payment difference",
    );
    const qrText = text(p.qr, 700);
    const qrInfo = paymentQr.parse(qrText);
    const qrConflicts = paymentQr.conflicts(evidence?.result, qrInfo);
    payment = {
      bank,
      reference,
      actual,
      reason,
      difference: actual - amount,
      reading: evidence?.result,
      qr: qrText,
      qrInfo,
      qrConflicts,
    };
  }
  return {
    post: { ...draft, allocations:draft.allocations.map(a=>catalog.convert(s,a)), pricingVersion: 1 },
    payment,
    after(b) {
      if (f) attach(b, doc(f, f.owner));
      if (invoiceKey)
        b.invoiceKey = {
          ...invoiceKey,
          supplierId: b.supplierId,
          tin: key(b.tin),
        };
      b.invoiceStatus = f ? "Invoice attached" : "Invoice unattached";
      if (f) {
        b.invoiceAttachedAt = now();
        b.invoiceReference = draft.ref;
        b.invoiceReading = r;
      }
      if(checks)b.documentChecks=checks;
      if(checks?.slipPending)b.slipStatus="Bank slip pending";
      else if(docs.some(x=>x.kind==="Transfer slip"))b.slipStatus="Bank slip attached";
      if(modern && !voucher && !manual){
        const seller=s.suppliers.find(x=>x.id===+b.supplierId);
        if(seller){
          const names=[draft.supplierPrinted,r?.supplier?.name,r?.supplier?.nameEnglish,r?.supplier?.nameAmharic,draft.supplier].map(x=>String(x||"").trim()).filter(Boolean);
          const norm=v=>String(v).toLowerCase().replace(/[^a-z0-9\u1200-\u137f]+/g," ").trim();
          const existing=new Set([seller.name,seller.nameEnglish,seller.morName,...(seller.aliases||[])].map(norm));
          const add=[];for(const n of names){const k=norm(n);if(k&&!existing.has(k)){existing.add(k);add.push(n);}}
          if(add.length)seller.aliases=[...new Set([...(seller.aliases||[]),...add])].slice(0,30);
        }
      }
      if(modern){
        b.purchaseType=deferred?"Pending documents":undocumented?"Undocumented purchase":voucher?"Purchase voucher":invoice?"Invoice":"Without invoice";
        b.paymentMethod="Bank transfer";
        b.recordedAt=now();
        b.receiptDate=draft.receiptDate;
        b.receiptCalendar=r?.calendar;
        b.checkStatus=docs.some(x=>x.kind==="Check payment receipt")?"Attached":"Pending";
        if(!invoice)b.invoiceStatus=deferred?"Not attached yet":undocumented?"No document":voucher?"Voucher attached":"Receipt attached";
      }
      if(shared){
        if(priceDecision)applyPriceDecision(s,draft,priceDecision);
        if(priceDecision)b.priceDecision=priceDecision;
        const supplier=s.suppliers.find(x=>x.id===b.supplierId);
        for(const [i,a] of draft.allocations.entries()){
          const m=catalog.source(s,a.item);
          const submitted=review.draft.allocations[i];
          if(m.parentId && submitted.savedPackFactor)check((m.packs?.find(p=>p.id===a.pack)?.factor||1000)===submitted.savedPackFactor,"Pack size changed. Return for correction.");
          if(m.parentId)check(m.conversion===review.draft.allocations[i].conversion,"Conversion changed. Return for correction.");
          if(supplier && draft.supplierId!=="unknown"){
            if(a.proposedMini && !m.supplierId)m.supplierId=supplier.id;
            supplier.materialIds=[...new Set([...(supplier.materialIds||[]),m.parentId||m.materialId])];
          }
        }
      }
      b.purchaseDetails = draft;
      if (review) {
        b.reviewId = review.id;
        b.requestedBy = review.actor;
        review.approvedDetails = draft;
      }
      if (payment) {
        financeRules.normalizePayments(b);
        const entry=financeRules.recordPayment(b,payment);
        if(payment.partial){
          b.state="Partially paid";
          b.paymentStatus="Partially paid";
        }
        if(review){review.paymentId=entry.id;review.priceDecision=priceDecision;}
      }
      if(modern&&!b.purchaseType)b.purchaseType=undocumented?"Undocumented purchase":voucher?"Purchase voucher":invoice?"Invoice":"Without invoice";
      if(modern){
        b.buyerTin=draft.buyerTin||"";
        b.companyTin=draft.companyTin||"";
        b.morVerification=draft.mor||null;
        b.documentStatus=financeRules.documentSummary(b.purchaseType,b);
      }
      finish(b, c.reason);
    },
  };
}
module.exports = { prepare, identity, assertUnique, duplicate, PAYMENT_TOLERANCE };
