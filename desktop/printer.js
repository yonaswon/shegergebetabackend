const path = require("node:path");
const { spawnSync } = require("node:child_process");
const escpos = require("./escpos");

function helperPath() {
  return path.join(process.cwd(), ".tools", "windows", "GebetaPrint.exe");
}
function helper(args, input = "") {
  const exe = helperPath();
  const result = spawnSync(exe, args, {
    input,
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 10000000,
  });
  if (result.error)
    throw Error("Printer helper unavailable. Rebuild the Windows package. " + result.error.message);
  if (result.status !== 0)
    throw Error(
      (result.stderr || result.stdout || "Printer helper failed").trim().slice(0, 400),
    );
  return (result.stdout || "").trim();
}
function list() {
  return JSON.parse(helper(["list"]));
}
function printBytes(printer, bytes) {
  const info = JSON.parse(
    helper(["print", String(printer || "")], Buffer.from(bytes).toString("base64")),
  );
  return { ...info, bytes: bytes.length };
}
function printReceipt(body) {
  if (!body || !body.sale) throw Error("No receipt to print");
  const built = escpos.build(body.sale, body.template || {}, body.options || {});
  const sent = printBytes(body.printer || "", built.bytes);
  return {
    ...sent,
    bytes: built.bytes.length,
    pickupPrinted: built.pickupPrinted,
    vouchers: built.vouchers,
    paper: built.paper,
    width: built.width,
  };
}
function printStaffFood(body) {
  if (!body || !body.line) throw Error("No staff food slip to print");
  const built = escpos.buildStaffFood(body.line, body.options || {});
  const sent = printBytes(body.printer || "", built.bytes);
  return { ...sent, bytes: built.bytes.length, paper: built.paper, width: built.width };
}
function printTest(body) {
  const paper = String(body?.paper) === "58" ? "58" : "80";
  const built = escpos.buildTest(body?.printer || "", paper, {
    cut: body?.cut !== false,
    feedLines: body?.feedLines ?? 4,
  });
  const sent = printBytes(body?.printer || "", built.bytes);
  return { ...sent, bytes: built.bytes.length, paper, width: built.width };
}
module.exports = { list, printBytes, printReceipt, printStaffFood, printTest, helperPath };
