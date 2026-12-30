const { key, banks, inclusiveLineAmounts } = require("./purchase-reader");
const paymentQr = require("../desktop/ui/payment-qr");
const catalog = require("./mini-materials");
const units = require("./units");
const fifo = require("./fifo");
function check(ok, message) {
  if (!ok) throw Error(message);
}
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
  if (
    a.fs &&
    a.fs === b.fs &&
    a.machine &&
    b.machine &&
    a.machine === b.machine
  )
    return true;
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
      b.state !== "Reversed" &&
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
    phone: text(d.phone, 40),
    supplier: text(d.supplier),
    tin: text(d.tin, 30),
    supplierChoice: d.supplierChoice === "new" ? "new" : undefined,
    invoice: d.invoice,
    ref: text(d.ref),
    note: text(d.note, 700),
    receiptDate: text(d.receiptDate, 60),
    printedTotal: text(d.printedTotal, 30),
    receiptVersion: d.receiptVersion === 1 ? 1 : undefined,
    allocations: (d.allocations || []).slice(0, 100).map((r) => ({
      scanIndex: Number.isInteger(r.scanIndex) ? r.scanIndex : undefined,
      accepted: r.accepted === true,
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
    (r.needsReview && !(d.receiptVersion && r.confirmable &&
      r.lines.every((l,i) => !l.needsConfirmation || d.allocations[i]?.accepted))) ||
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
    if (!reviewing && draft.receiptVersion && source.needsConfirmation && row.item)
      check(row.accepted, "Confirm the highlighted receipt line");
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
function checkSlip(s, file, invoiceHash) {
  check(file.kind==="Transfer slip" && file.status!=="Reading","Finish reading the bank slip");
  check(file.hash!==invoiceHash,"Upload the bank transfer slip separately");
  const used=x=>x.documents?.some(d=>d.kind==="Transfer slip" && d.hash===file.hash);
  check(!s.purchases.some(b=>b.state!=="Reversed" && used(b)) &&
    !s.purchaseReviews.some(q=>q.state==="Pending" && used(q)),"Transfer slip already submitted");
}
function slipIssues(slip, amount) {
  const issues=[];
  if(!slip?.amount || slip.error || slip.warnings?.length)issues.push("Verify bank transfer slip");
  if(slip?.amount && slip.amount!==amount)issues.push("Transfer amount differs");
  return issues;
}
function prepare(ctx) {
  const { s, admin, user, c, find, add, files, writable, money } = ctx;
  const queue = (s.purchaseReviews ||= []);
  const review = c.op === "review" ? find(queue, c.reviewId) : null;
  if (review) {
    check(admin && review.state === "Pending", "Pending admin review required");
    if (c.decision === "reject") {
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
      return { detail: "Rejected " + review.kind + " #" + review.id };
    }
    check(c.decision === "approve", "Choose a review decision");
  }
  if (c.op==="slip" || review?.kind==="Bank slip") {
    const b=find(s.purchases,review?.purchaseId || c.purchaseId);
    check(b.state!=="Reversed" && b.invoiceAttachedAt &&
      b.slipStatus===(review?"Bank slip in review":"Bank slip pending"),"No pending bank slip");
    if(!admin)for(const row of b.allocations)writable(row.store);
    const amount=b.net+(b.vat||0);
    let evidence=review?.documents[0], checks=review?.checks;
    if(!review){
      check(c.slipId,"Upload bank slip");
      const file=files.read(c.slipId,user,admin);
      check(file.owner===user,"Upload bank slip");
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
  const id = review?.invoiceId || c.invoiceId;
  const f = id ? files.read(id, user, admin) : null;
  check(
    !f || (f.kind === "Invoice" && f.status !== "Reading"),
    "Finish reading the invoice first",
  );
  const proof = {};
  if(kind==="Purchase" && !review && c.evidenceVersion===1){
    const loadProof=(id,kind)=>{
      check(id,"Upload "+kind);
      const file=files.read(id,user,admin);
      check(file.owner===user && file.kind===kind && file.status!=="Reading","Check "+kind);
      return file;
    };
    if(c.invoice==="Invoice"){
      check(f && f.owner===user,"Upload the receipt");
      if(c.slipId){
        proof.slip=loadProof(c.slipId,"Transfer slip");
        checkSlip(s,proof.slip,f.hash);
      }
    }else{
      proof.front=loadProof(c.frontId,"Seller ID front");
      proof.back=loadProof(c.backId,"Seller ID back");
      check(proof.front.hash!==proof.back.hash,"Upload both different sides of the ID");
      if(c.documentId)proof.document=loadProof(c.documentId,"Purchase document");
    }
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
      b.kind !== "Asset" && b.state !== "Reversed" && !b.invoiceAttachedAt && f,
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
        !key(reference) ||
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
    check(key(reference), "Confirm invoice number");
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
  const input = kind === "Request" && review ? review.draft : c;
  check(
    Array.isArray(input.allocations) &&
      input.allocations.length > 0 &&
      input.allocations.length <= 100,
    "Add up to 100 materials",
  );
  const draft = summary(input);
  if(ctx.role==="F&B")check(draft.supplierChoice!=="new" && draft.supplierId,"Choose an existing supplier");
  if (kind === "Request") draft.invoice = "Non-invoice";
  const invoice = draft.invoice === "Invoice";
  check(invoice || draft.invoice === "Non-invoice", "Choose document type");
  check(invoice || !id, "Invoice image belongs to invoice purchases");
  if (invoice && (!admin || (draft.receiptVersion && !review))) check(f, "An invoice photo is required");
  const invoiceKey = invoice ? identity(s, draft, f) : null;
  if (invoiceKey) assertUnique(s, invoiceKey, review);
  if (review?.kind === "Purchase" && review.draft.invoice === "Invoice")
    check(invoice, "Retain the invoice during approval");
  for (const a of draft.allocations) {
    check(a.splits.length, "Choose a receiving inventory");
    for (const part of a.splits) writable(part.store);
    if (a.item) {
      const m = catalog.source(s, a.item);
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
  const priceDifference = r?.lines && receiptPricing(s, r, draft, review);
  for(const a of draft.allocations)if(a.item && +a.item<=-1000000000)catalog.convert(s,a);
  if (draft.receiptVersion && !review && kind === "Purchase" && invoice && r?.lines?.length) {
    check(draft.allocations.some(row => row.scanIndex != null), "Keep a receipt line or scan again");
  }
  let pending = !review && (kind === "Request" || priceDifference ||
    (!admin && !directManual && (!invoice || !matches(s, r, draft))));
  let amount;
  try {
    amount = lines(s, draft.allocations).reduce((n, l, i) => n + (draft.allocations[i].receiptRate?.amount ?? l.amount), 0);
  } catch (e) {
    if (!pending || kind === "Request") throw e;
  }
  let checks=review?.checks;
  if(kind==="Purchase" && !review && c.evidenceVersion===1){
    const issues=[];
    if(r?.error)issues.push("Document could not be read");
    if(invoice){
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
    const rec = add(queue, {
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
    });
    return { detail: kind + " submitted #" + rec.id };
  }
  check(!invoice || key(draft.ref), "Confirm invoice reference");
  let payment = null;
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
    check(
      !s.purchases.some(
        (x) =>
          x.state !== "Reversed" &&
          x.payment?.bank === bank &&
          key(x.payment.reference) === key(reference),
      ),
      "Payment reference already recorded",
    );
    const reason = text(p.reason, 500);
    check(
      actual === amount || reason,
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
      b.purchaseDetails = draft;
      if (review) {
        b.reviewId = review.id;
        b.requestedBy = review.actor;
        review.approvedDetails = draft;
      }
      if (payment) b.payment = payment;
      finish(b, c.reason);
    },
  };
}
module.exports = { prepare, identity, assertUnique, duplicate };
