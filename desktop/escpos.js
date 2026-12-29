/* Direct ESC/POS receipt builder for thermal receipt printers.
   Default layout: EPSON TM-T20II, 80 mm paper = 48 columns at Font A (32 at 58 mm).
   Every text line is wrapped to the column width so amounts never clip. */
const receiptSplit = require("./ui/receiptSplit");
const INTERNAL_NOTE = receiptSplit.INTERNAL_NOTE;
const INTERNAL_LINES = receiptSplit.INTERNAL_LINES;
const ETHIOPIC_BITMAPS = receiptSplit.ETHIOPIC_BITMAPS;
const ETHIOPIC_DATA = ETHIOPIC_BITMAPS.map((b) =>
  Buffer.from(b.b64, "base64"),
);
function internalFooter(add, raster) {
  add(INTERNAL_LINES[0], { align: "center", bold: true });
  raster(0);
}
function rasterCommand(r, widthDots) {
  const dots =
    Number.isFinite(Number(widthDots)) && Number(widthDots) > 0
      ? Math.min(1024, Math.max(64, Math.round(Number(widthDots))))
      : r.widthDots === 384
        ? 384
        : 576;
  const widthBytes = Math.ceil(dots / 8);
  const srcBytes = Math.ceil(r.w / 8);
  const offset = Math.max(0, Math.floor((dots - r.w) / 2));
  const header = Buffer.from([
    0x1d,
    0x76,
    0x30,
    0x00,
    widthBytes & 0xff,
    (widthBytes >> 8) & 0xff,
    r.h & 0xff,
    (r.h >> 8) & 0xff,
  ]);
  const rows = [];
  for (let y = 0; y < r.h; y++) {
    const row = Buffer.alloc(widthBytes);
    for (let x = 0; x < r.w; x++) {
      const source = r.data[y * srcBytes + (x >> 3)];
      if (source & (1 << (7 - (x & 7)))) {
        const dx = x + offset;
        if (dx >= 0 && dx < dots) row[dx >> 3] |= 1 << (7 - (dx & 7));
      }
    }
    rows.push(row);
  }
  return Buffer.concat([header, ...rows, Buffer.from("\n")]);
}
const INIT = [0x1b, 0x40];
const ALIGN = { left: [0x1b, 0x61, 0], center: [0x1b, 0x61, 1], right: [0x1b, 0x61, 2] };
const BOLD_ON = [0x1b, 0x45, 1], BOLD_OFF = [0x1b, 0x45, 0];
const DOUBLE_STRIKE_ON = [0x1b, 0x47, 1], DOUBLE_STRIKE_OFF = [0x1b, 0x47, 0];
const DOUBLE_HEIGHT = [0x1d, 0x21, 0x01], NORMAL_SIZE = [0x1d, 0x21, 0x00];
const LINE_SPACING_DEFAULT = [0x1b, 0x32];
const DOTS_PER_MM = 8; // 203 dpi thermal head
const leftMargin = (dots) => [0x1d, 0x4c, dots & 0xff, (dots >> 8) & 0xff]; // GS L
const printAreaWidth = (dots) => [0x1d, 0x57, dots & 0xff, (dots >> 8) & 0xff]; // GS W
const charSpacing = (dots) => [0x1b, 0x20, dots & 0xff]; // ESC SP
const lineSpacing = (dots) => [0x1b, 0x33, dots & 0xff]; // ESC 3
const FEED = (n) => [0x1b, 0x64, Math.max(0, Math.min(255, n | 0))];
const CUT_PARTIAL = [0x1d, 0x56, 0x42, 0x03]; // feed 3 lines and partial cut (ignored by cutterless models)
const UNICODE_MAP = {
  "×": "x", "·": "-", "•": "-", "—": "-", "–": "-", "−": "-", "’": "'", "‘": "'",
  "“": '"', "”": '"', "…": "...", "→": "->", "✓": "OK", "é": "e", "è": "e", "á": "a",
};

function sanitize(value) {
  return String(value ?? "")
    .replace(/[×·•—–−’‘“”…→✓éèá]/g, (c) => UNICODE_MAP[c] || c)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "?");
}
function wrap(text, width) {
  const clean = sanitize(text).replace(/\s+/g, " ").trim();
  if (!clean) return [""];
  if (width < 1) return [clean];
  const out = [];
  let current = "";
  for (const word of clean.split(" ")) {
    if (word.length > width) {
      if (current) { out.push(current); current = ""; }
      for (let i = 0; i < word.length; i += width) out.push(word.slice(i, i + width));
      continue;
    }
    if (!current) current = word;
    else if (current.length + 1 + word.length <= width) current += " " + word;
    else { out.push(current); current = word; }
  }
  if (current) out.push(current);
  return out;
}
function money(cents) {
  const n = Math.round(Number(cents) || 0);
  const sign = n < 0 ? "-" : "";
  return sign + (Math.abs(n) / 100).toFixed(2);
}
function normalizeTemplate(raw = {}) {
  const t = raw || {};
  const cols = t.columns || {};
  const pickup = t.pickup || {};
  const paper = t.paper === "58" ? "58" : "80";
  return {
    paper,
    columns: paper === "58" ? 32 : 48,
    header: t.header ?? "Sheger Gebeta",
    title: t.title || "",
    address: t.address || "",
    phone: t.phone || "",
    taxId: t.taxId || "",
    align: t.align === "left" ? "left" : "center",
    dividerChar: String(t.dividerChar || "-").slice(0, 1) || "-",
    voucher: t.voucher !== false,
    voucherLabel: t.voucherLabel || "Sales voucher",
    prefix: t.prefix ?? "SV",
    codeDigits: Math.max(3, Math.min(8, Number(t.codeDigits) || 3)),
    showDate: t.showDate !== false,
    showTerminal: t.showTerminal !== false,
    showWaiter: t.showWaiter !== false,
    showCustomer: t.showCustomer !== false,
    showTable: t.showTable !== false,
    showInvoice: t.showInvoice !== false,
    showOrderCode: t.showOrderCode !== false,
    columnsQty: t.columns ? cols.qty !== false : true,
    columnsPrice: t.columns ? !!cols.price : !!t.showPrice,
    columnsAmount: t.columns ? cols.amount !== false : true,
    showSubtotal: t.showSubtotal !== false,
    showDiscount: t.showDiscount !== false,
    showMeal: t.showMeal !== false,
    showTax: t.showTax !== false,
    taxLabel: t.taxLabel || "VAT included",
    showNote: !!t.showNote,
    showPaymentSummary: !!t.showPaymentSummary,
    showCopyMark: t.showCopyMark !== false,
    copyLabel: t.copyLabel || "COPY",
    footer: t.footer ?? "Thank you",
    footer2: t.footer2 || "",
    bottomFeedLines: Math.max(0, Math.min(12, Number(t.bottomFeedLines) || 0)),
    pickup: {
      enabled: t.pickup ? pickup.enabled !== false : t.pickupEnabled !== false,
      title: pickup.title || t.pickupTitle || "Pickup slip",
      showItems: t.pickup ? pickup.showItems !== false : t.pickupShowItems !== false,
      showTotal: t.pickup ? pickup.showTotal === true : t.pickupShowTotal === true,
      footer: pickup.footer || t.pickupFooter || "Present this slip when collecting your order.",
    },
  };
}
function moneyText(cents) { return money(cents); }

const BOLD_MODES = ["strong", "emphasized", "double", "normal"];
function normalizePrinterSettings(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const present = (k) => o[k] !== undefined && o[k] !== null && o[k] !== "";
  const advanced = ["printWidthMm", "leftPaddingMm", "rightPaddingMm", "columns", "rollWidthMm"].some(present);
  const legacy58 = String(o.paper || "") === "58" && !advanced;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const number = (key, fallback, min, max) => {
    const value = present(key) ? Number(o[key]) : fallback;
    return clamp(Number.isFinite(value) ? value : fallback, min, max);
  };
  const rollWidthMm = number("rollWidthMm", legacy58 ? 58 : 80, 20, 120);
  const printWidthMm = number("printWidthMm", legacy58 ? 48 : 72, 10, 120);
  const leftPaddingMm = number("leftPaddingMm", legacy58 ? 0 : 3, 0, 40);
  const rightPaddingMm = number("rightPaddingMm", legacy58 ? 0 : 5, 0, 40);
  const charSpacingDots = Math.round(number("charSpacingDots", 0, 0, 40));
  const lineSpacingDots = Math.round(number("lineSpacingDots", 0, 0, 255));
  const boldMode = BOLD_MODES.includes(o.boldMode) ? o.boldMode : "strong";
  const printWidthDots = Math.round(
    clamp(printWidthMm * DOTS_PER_MM, 64, 1024),
  );
  const leftPaddingDots = Math.round(clamp(leftPaddingMm * DOTS_PER_MM, 0, 512));
  const rightPaddingDots = Math.round(clamp(rightPaddingMm * DOTS_PER_MM, 0, 512));
  // Thermal printers use wider glyph cells than 12 dots on many 80 mm models.
  // 42 columns is the safe full-width default for 72 mm print width / 3 mm left padding.
  const autoColumns = Math.max(
    16,
    Math.min(96, Math.floor(Math.max(0, printWidthDots - leftPaddingDots) / 13)),
  );
  const columns = Math.round(
    number("columns", legacy58 ? 32 : autoColumns, 16, 96),
  );
  const paper = rollWidthMm <= 62 ? "58" : "80";
  return {
    paper,
    rollWidthMm,
    printWidthMm,
    leftPaddingMm,
    rightPaddingMm,
    columns,
    charSpacingDots,
    lineSpacingDots,
    boldMode,
    printWidthDots,
    leftPaddingDots,
    rightPaddingDots,
  };
}

function paperFromPrinterName(printerName) {
  const name = String(printerName || "").toLowerCase();
  if (!name) return "";
  if (/(?:^|[^0-9])58(?:\s*mm)?(?:[^0-9]|$)|xp-?58|pos-?58|tm-?p20|tm-?p60|m-?p20/.test(name))
    return "58";
  if (
    /(?:^|[^0-9])80(?:\s*mm)?(?:[^0-9]|$)|xp-?80|pos-?80|tm-?t20|tm-?t70|tm-?t82|tm-?t88|tm-?m30|tm-?u220/.test(
      name,
    )
  )
    return "80";
  return "";
}
/** Resolve the physical roll width: 80 mm printers (Epson TM-T20II) always print 80 mm. */
function resolvePaper(printerName, templatePaper, requestedPaper) {
  const detected = paperFromPrinterName(printerName);
  if (detected === "80") return "80";
  if (requestedPaper === "58" || requestedPaper === "80") return requestedPaper;
  if (detected) return detected;
  return String(templatePaper) === "58" ? "58" : "80";
}

/** Build a plain-text line description; printer.js turns this into ESC/POS bytes. */
function layoutReceipt(sale, rawTemplate, opts = {}) {
  const t = normalizeTemplate(rawTemplate);
  const paperOverride = String(opts.paper || "");
  const paper = paperOverride === "58" ? "58" : paperOverride === "80" ? "80" : t.paper;
  const W = Number(opts.columns) > 0 ? Math.round(Number(opts.columns)) : paper === "58" ? 32 : 42;
  const widthDots = Number(opts.widthDots) > 0 ? Math.round(Number(opts.widthDots)) : paper === "58" ? 384 : 576;
  const lines = [];
  const add = (text, style = {}) => {
    for (const row of wrap(text, W)) lines.push({ text: row, ...style });
  };
  const blank = () => lines.push({ text: "" });
  const align = (text, where, style = {}) => {
    const clean = sanitize(text).slice(0, W);
    lines.push({ text: clean, align: where, ...style });
  };
  const divider = (style = {}) => lines.push({ text: t.dividerChar.repeat(W), ...style });
  const twoCol = (left, right, style = {}) => {
    const l = sanitize(left), r = sanitize(right);
    const room = W - r.length - 1;
    if (room < 8) {
      for (const row of wrap(l, W)) lines.push({ text: row, ...style });
      lines.push({ text: r, align: "right", ...style });
      return;
    }
    const chunks = wrap(l, room);
    lines.push({ text: chunks[0].padEnd(room) + " " + r, ...style });
    for (const extra of chunks.slice(1))
      lines.push({ text: "  " + extra, ...style });
  };
  const head = (title, delivery = false) => {
    align(t.header, "center", { bold: true, doubleHeight: true });
    if (delivery) align("Delivery order", "center", { bold: true, doubleHeight: true });
    if (title) add(title, { align: "center", bold: true });
    for (const value of [t.address, t.phone, t.taxId].filter(Boolean))
      add(value, { align: "center" });
  };
  const copyMark = () => {
    if (opts.copy && t.showCopyMark) {
      add("*** " + t.copyLabel + " ***", { align: "center", bold: true, doubleHeight: true });
    }
  };
  const codeDigits = t.codeDigits;
  const code = String(sale.code ?? "").padStart(codeDigits, "0");
  const voucherNo = `${t.prefix}-${receiptSplit.terminalLabel(sale.terminal)}-${sale.date}-${Number(sale.series || 0)}-${code}${sale.voucherSuffix ? "-" + sale.voucherSuffix : ""}`;
  const total = sale.total ?? (sale.lines || []).reduce((n, l) => n + (l.amount ?? Math.round((l.price || 0) * (l.n || 0))), 0);
  const due = Math.max(0, (sale.due || 0) - (sale.refundedAmount || 0));

  copyMark();
  head(t.title, sale.tender === "delivery" || !!sale.deliveryAppId);
  divider();
  if (t.voucher) {
    add(t.voucherLabel);
    add(voucherNo);
  }
  if (t.showOrderCode) align("Order " + code, "center", { bold: true, doubleHeight: true });
  if (sale.stationLabel) add(sale.stationLabel, { align: "center", bold: true });
  const meta = [];
  if (t.showDate) meta.push(["Date", receiptSplit.formatSaleDateTime(sale) || sale.date]);
  if (sale.actor) meta.push(["User", sale.actor]);
  const recipient = receiptSplit.waiterName(sale);
  if (t.showWaiter && sale.tender === "delivery") meta.push(["Delivery", sale.deliveryApp || sale.name]);
  else if ((sale.mealInfo || t.showWaiter) && recipient) meta.push(["Waiter", recipient]);
  if (t.showTerminal) meta.push(["Counter", receiptSplit.terminalLabel(sale.terminal)]);
  if (t.showInvoice && sale.invoice) meta.push(["Document", sale.invoice]);
  if (t.showCustomer && sale.customerName) meta.push(["Customer", sale.customerName]);
  if (t.showTable && sale.table) meta.push([sale.service || "Service", sale.table]);
  for (const [label, value] of meta) {
    const prefix = label + ": ";
    const chunks = wrap(value, Math.max(8, W - prefix.length));
    lines.push({ text: (prefix + chunks[0]).slice(0, W) });
    for (const extra of chunks.slice(1)) lines.push({ text: "  " + extra });
  }
  divider();
  const mealReceipt = !!sale.mealInfo;
  for (const l of sale.lines || []) {
    const qty = String(l.n ?? 1) + (l.unit === "kg" ? "kg" : "");
    const name = l.name ?? "";
    const amount = l.amount ?? Math.round((l.price || 0) * (l.n || 0));
    if (mealReceipt) {
      const left = (t.columnsQty || Number(l.n) !== 1 ? qty + " x " : "") + name;
      for (const row of wrap(left, W)) lines.push({ text: row });
    } else {
      for (const row of wrap(name, W)) lines.push({ text: row });
      const unitPrice = l.price ?? (Number(l.n) ? amount / Number(l.n) : 0);
      const calc = qty + " x " + money(unitPrice);
      if (t.columnsAmount) twoCol(calc, money(amount));
      else for (const row of wrap(calc, W)) lines.push({ text: row });
    }
    if (t.showNote && l.note)
      for (const row of wrap("* " + l.note, W - 2)) lines.push({ text: "  " + row });
  }
  divider();
  if (!mealReceipt && t.showSubtotal) twoCol("Subtotal", money(total));
  if(sale.special){
    twoCol("Special "+sale.special.status,money(sale.special.amount))
    twoCol("Paid at order",money(sale.special.paid))
  }
  if (!mealReceipt && t.showDiscount && sale.discount&&!sale.special) twoCol("Discount", "- " + money(sale.discount));
  if (sale.refundedAmount) twoCol("Refunded", money(sale.refundedAmount));
  divider();
  const totalLine = "TOTAL ETB " + money(due);
  if (sanitize(totalLine).length <= W)
    lines.push({ text: sanitize(totalLine), align: "right", bold: true, doubleHeight: true });
  else {
    lines.push({ text: "TOTAL", align: "right", bold: true });
    lines.push({ text: "ETB " + money(due), align: "right", bold: true, doubleHeight: true });
  }
  if (t.showPaymentSummary && (sale.cash || sale.bank || sale.tip)) {
    const parts = [];
    if (sale.cash) parts.push("Cash " + money(sale.cash));
    if (sale.bank) parts.push("Bank " + money(sale.bank));
    if (sale.tip) parts.push("Tip " + money(sale.tip));
    for (const row of wrap(parts.join(" | "), W)) lines.push({ text: row, align: "center" });
  }
  if (t.footer) add(t.footer, { align: "center" });
  if (t.footer2) add(t.footer2, { align: "center" });
  internalFooter(add, (index) =>
    lines.push({
      text: "",
      align: "center",
      raster: {
        ...ETHIOPIC_BITMAPS[index],
        data: ETHIOPIC_DATA[index],
        widthDots,
      },
    }),
  );
  return { lines, width: W, paper, widthDots, template: t };
}
function layoutPickup(sale, rawTemplate, opts = {}) {
  const t = normalizeTemplate(rawTemplate);
  const paperOverride = String(opts.paper || "");
  const paper = paperOverride === "58" ? "58" : paperOverride === "80" ? "80" : t.paper;
  const W = Number(opts.columns) > 0 ? Math.round(Number(opts.columns)) : paper === "58" ? 32 : 42;
  const widthDots = Number(opts.widthDots) > 0 ? Math.round(Number(opts.widthDots)) : paper === "58" ? 384 : 576;
  const lines = [];
  const add = (text, style = {}) => { for (const row of wrap(text, W)) lines.push({ text: row, ...style }); };
  const align = (text, where, style = {}) => {
    const clean = sanitize(text).slice(0, W);
    lines.push({ text: clean, align: where, ...style });
  };
  const divider = () => lines.push({ text: t.dividerChar.repeat(W) });
  const code = String(sale.code ?? "").padStart(t.codeDigits, "0");
  if (opts.copy && t.showCopyMark)
    align("*** " + t.copyLabel + " ***", "center", { bold: true, doubleHeight: true });
  align(t.header, "center", { bold: true, doubleHeight: true });
  if (sale.tender === "delivery" || sale.deliveryAppId)
    align("Delivery order", "center", { bold: true, doubleHeight: true });
  align(t.pickup.title, "center", { bold: true });
  divider();
  align("ORDER " + code, "center", { bold: true, doubleHeight: true });
  const meta = [];
  if (t.showDate) meta.push("Date: " + (receiptSplit.formatSaleDateTime(sale) || sale.date));
  if (t.showTerminal) meta.push("Counter: " + sale.terminal);
  const recipient = receiptSplit.waiterName(sale);
  if ((sale.mealInfo || t.showWaiter) && recipient) meta.push("Waiter: " + recipient);
  if (t.showCustomer && sale.customerName) meta.push("Customer: " + sale.customerName);
  if (t.showTable && sale.table) meta.push((sale.service || "Service") + ": " + sale.table);
  for (const item of meta) add(item);
  divider();
  if (t.pickup.showItems) {
    for (const l of sale.lines || []) {
      const qty = String(l.n ?? 1) + (l.unit === "kg" ? "kg" : "");
      const left = (t.columnsQty ? qty + " x " : "") + (l.name ?? "");
      const chunks = wrap(left, W);
      for (const chunk of chunks) lines.push({ text: chunk });
      if (t.showNote && l.note) for (const row of wrap("* " + l.note, W - 2)) lines.push({ text: "  " + row });
    }
    divider();
  }
  if (t.pickup.showTotal) {
    const totalLine = "TOTAL ETB " + money(Math.max(0, (sale.due || 0) - (sale.refundedAmount || 0)));
    if (sanitize(totalLine).length <= W) lines.push({ text: sanitize(totalLine), align: "right", bold: true, doubleHeight: true });
    else align(totalLine, "right", { bold: true });
  }
  if (t.pickup.footer) add(t.pickup.footer, { align: "center" });
  internalFooter(add, (index) =>
    lines.push({
      text: "",
      align: "center",
      raster: {
        ...ETHIOPIC_BITMAPS[index],
        data: ETHIOPIC_DATA[index],
        widthDots,
      },
    }),
  );
  return { lines, width: W, paper, widthDots, template: t };
}
function encodeLines(lines, cut = true, feedLines = 4, settings = "80") {
  const chunks = [];
  const push = (arr) => { chunks.push(Buffer.from(arr)); };
  const geometry =
    typeof settings === "string"
      ? normalizePrinterSettings({ paper: settings })
      : normalizePrinterSettings(settings);
  const bold = geometry.boldMode === "strong" || geometry.boldMode === "emphasized";
  const doubleStrike = geometry.boldMode === "strong" || geometry.boldMode === "double";
  push(INIT);
  push(leftMargin(geometry.leftPaddingDots));
  push(printAreaWidth(geometry.printWidthDots));
  push(charSpacing(geometry.charSpacingDots));
  if (geometry.lineSpacingDots > 0) push(lineSpacing(geometry.lineSpacingDots));
  for (const line of lines) {
    if (line.raster) {
      push(rasterCommand(line.raster, geometry.printWidthDots));
      continue;
    }
    push(ALIGN[line.align || "left"] || ALIGN.left);
    push(bold ? BOLD_ON : BOLD_OFF);
    push(doubleStrike ? DOUBLE_STRIKE_ON : DOUBLE_STRIKE_OFF);
    push(line.doubleHeight ? DOUBLE_HEIGHT : NORMAL_SIZE);
    push(Buffer.from(sanitize(line.text) + "\n", "latin1"));
  }
  push(NORMAL_SIZE);
  push(BOLD_OFF);
  push(DOUBLE_STRIKE_OFF);
  push(ALIGN.left);
  if (geometry.lineSpacingDots > 0) push(LINE_SPACING_DEFAULT);
  if (feedLines > 0) push(FEED(feedLines));
  if (cut) push(CUT_PARTIAL);
  return Buffer.concat(chunks);
}
/** Build complete ESC/POS byte stream for a sale (sale slip, then optional Butcher pickup slip). */
function build(sale, rawTemplate, opts = {}) {
  const t = normalizeTemplate(rawTemplate);
  const paperHint = ["58", "80"].includes(String(opts.paper || ""))
    ? String(opts.paper)
    : t.paper;
  const geometry = normalizePrinterSettings({ ...opts, paper: paperHint });
  const cut = opts.cut !== false;
  const feed = Math.max(0, Math.min(12, Number(opts.feedLines ?? 4) + t.bottomFeedLines));
  const layoutOpts = {
    ...opts,
    paper: geometry.paper,
    columns: geometry.columns,
    widthDots: geometry.printWidthDots,
  };
  const parts = [];
  const vouchers = receiptSplit.splitSale(sale);
  for (const voucher of vouchers) {
    const saleLayout = layoutReceipt(voucher, t, layoutOpts);
    parts.push(encodeLines(saleLayout.lines, cut, feed, geometry));
  }
  let pickupPrinted = false;
  if (opts.pickup && sale.terminal === "Butcher" && t.pickup.enabled) {
    const pickup = layoutPickup(sale, t, layoutOpts);
    parts.push(encodeLines(pickup.lines, cut, feed, geometry));
    pickupPrinted = true;
  }
  return {
    bytes: Buffer.concat(parts),
    pickupPrinted,
    vouchers: vouchers.length,
    paper: geometry.paper,
    width: geometry.columns,
    geometry,
  };
}
function buildTest(printerName, paper, opts = {}) {
  const geometry = normalizePrinterSettings({
    ...opts,
    paper: String(paper) === "58" ? "58" : "80",
  });
  const width = geometry.columns;
  const lines = [];
  const add = (s, style = {}) => { for (const row of wrap(s, width)) lines.push({ text: row, ...style }); };
  const center = (s, style = {}) => add(s, { ...style, align: "center" });
  center("Sheger Gebeta", { bold: true, doubleHeight: true });
  center("Printer test");
  lines.push({ text: "-".repeat(width) });
  add("Printer: " + (printerName || "system default"));
  add("Roll: " + geometry.rollWidthMm + " mm");
  add("Print width: " + geometry.printWidthMm + " mm (" + geometry.printWidthDots + " dots)");
  add("Padding: left " + geometry.leftPaddingMm + " mm (" + geometry.leftPaddingDots + " dots)");
  add("Padding right: " + geometry.rightPaddingMm + " mm (" + geometry.rightPaddingDots + " dots)");
  add("Columns: " + geometry.columns + " | char gap " + geometry.charSpacingDots + " dots");
  add("Line spacing: " + (geometry.lineSpacingDots > 0 ? geometry.lineSpacingDots + " dots" : "printer default"));
  add("Bold mode: " + geometry.boldMode);
  add("Mode: direct ESC/POS (RAW)");
  add("Time: " + receiptSplit.formatSaleDateTime({ time: new Date().toISOString() }));
  lines.push({ text: "-".repeat(width) });
  center("If this line is complete and not clipped,", {});
  center("the receipt width is configured correctly.");
  add("TOTAL ETB 1234.56", { align: "right", bold: true, doubleHeight: true });
  lines.push({ text: "-".repeat(width) });
  center("Test print OK");
  const bytes = encodeLines(
    lines,
    opts.cut !== false,
    Math.max(1, Number(opts.feedLines ?? 4)),
    geometry,
  );
  return { bytes, paper: geometry.paper, width, geometry };
}
function buildStaffFood(line, opts = {}) {
  const geometry = normalizePrinterSettings({
    ...opts,
    paper: String(opts.paper) === "58" ? "58" : "80",
  });
  const width = geometry.columns;
  const rows = wrap(line, width).map(text => ({text,bold:true}));
  const bytes = encodeLines(rows, opts.cut !== false, 1, geometry);
  return { bytes, paper: geometry.paper, width, geometry };
}
// Only accept packed monochrome pixels. The bridge owns all ESC/POS commands.
function encodeRasterPages(pages) {
  if (!Array.isArray(pages) || !pages.length || pages.length > 100) throw Error("Invalid receipt page count");
  let total = 0;
  const output = [];
  for (const page of pages) {
    const width = page?.width;
    if (!Number.isInteger(width) || width < 64 || width > 1720 || width % 8 ||
        !Array.isArray(page.strips) || !page.strips.length || page.strips.length > 120)
      throw Error("Invalid receipt geometry");
    const stride = width / 8;
    output.push(Buffer.from([...INIT,...ALIGN.left,...leftMargin(0)]));
    for (const strip of page.strips) {
      const h = strip?.height;
      if (!Number.isInteger(h) || h < 1 || h > 1024 || typeof strip.data !== "string" ||
          strip.data.length !== Math.ceil(stride*h/3)*4 || (total += stride*h) > 7000000)
        throw Error("Invalid receipt bitmap size");
      const bits = Buffer.from(strip.data,"base64");
      if (bits.length !== stride*h) throw Error("Incomplete receipt bitmap");
      // Small bands also work on devices with limited receive buffers.
      for (let y=0; y<h; y+=128) {
        const n=Math.min(128,h-y);
        output.push(Buffer.from([0x1d,0x76,0x30,0,stride&255,stride>>8,n,0]),
          bits.subarray(y*stride,(y+n)*stride));
      }
    }
    if (page.cut) output.push(Buffer.from([0x1d,0x56,0x42,0]));
  }
  return Buffer.concat(output);
}
module.exports = {
  encodeRasterPages,
  build,
  buildTest,
  buildStaffFood,
  layoutReceipt,
  layoutPickup,
  normalizeTemplate,
  normalizePrinterSettings,
  resolvePaper,
  paperFromPrinterName,
  wrap,
  sanitize,
  money,
  encodeLines,
};
