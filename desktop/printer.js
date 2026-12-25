const path = require("node:path");
const { spawnSync } = require("node:child_process");
const escpos = require("./escpos");

function helperPath() {
  const relative = path.join(__dirname, "..", ".tools", "windows", "GebetaPrint.exe");
  const fromCwd = path.join(process.cwd(), ".tools", "windows", "GebetaPrint.exe");
  return require("node:fs").existsSync(relative) ? relative : fromCwd;
}
function helper(args, input = "") {
  const exe = helperPath();
  const result = spawnSync(exe, args, {
    input,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 10000000,
  });
  if (result.error)
    throw Error("Printer helper unavailable (" + exe + "). " + result.error.message);
  if (result.status !== 0)
    throw Error(
      (result.stderr || result.stdout || "Printer helper failed").trim().slice(0, 400),
    );
  return (result.stdout || "").trim();
}
function list() {
  return JSON.parse(helper(["list"]));
}
function defaultPrinterName() {
  try {
    return list().default || "";
  } catch {
    return "";
  }
}
function printBytes(printer, bytes) {
  const info = JSON.parse(
    helper(["print", String(printer || "")], Buffer.from(bytes).toString("base64")),
  );
  return { ...info, bytes: bytes.length };
}
function printReceipt(body) {
  if (!body || !body.sale) throw Error("No receipt to print");
  const template = body.template || {};
  const normalized = escpos.normalizeTemplate(template);
  const printerName = body.printer || defaultPrinterName();
  const paper = escpos.resolvePaper(
    printerName,
    normalized.paper,
    body.options?.paper,
  );
  const built = escpos.build(body.sale, template, {
    ...(body.options || {}),
    paper,
  });
  const sent = printBytes(body.printer || "", built.bytes);
  return {
    ...sent,
    bytes: built.bytes.length,
    pickupPrinted: built.pickupPrinted,
    vouchers: built.vouchers,
    paper: built.paper,
    width: built.width,
    geometry: built.geometry,
  };
}
function printStaffFood(body) {
  if (!body || !body.line) throw Error("No staff food slip to print");
  const options = body.options || {};
  const printerName = body.printer || defaultPrinterName();
  const paper = ["58", "80"].includes(String(options.paper))
    ? String(options.paper)
    : escpos.resolvePaper(printerName, "80", "");
  const built = escpos.buildStaffFood(body.line, { ...options, paper });
  const sent = printBytes(body.printer || "", built.bytes);
  return {
    ...sent,
    bytes: built.bytes.length,
    paper: built.paper,
    width: built.width,
    geometry: built.geometry,
  };
}
function printTest(body) {
  const printerName = body?.printer || defaultPrinterName();
  const paper = escpos.resolvePaper(
    printerName,
    body?.templatePaper,
    body?.paper,
  );
  const built = escpos.buildTest(printerName || body?.printer || "", paper, {
    ...(body || {}),
    cut: body?.cut !== false,
    feedLines: body?.feedLines ?? 4,
  });
  const sent = printBytes(body?.printer || "", built.bytes);
  return {
    ...sent,
    bytes: built.bytes.length,
    paper: built.paper,
    width: built.width,
    geometry: built.geometry,
  };
}
module.exports = { list, printBytes, printReceipt, printStaffFood, printTest, helperPath };
