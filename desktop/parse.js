"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function parse(body) {
  if (typeof body.base64 !== "string" || body.base64.length > 13333336)
    throw Error("Choose a PDF up to 10 MB");
  const root = path.resolve(__dirname, "..");
  const script = path.join(__dirname, "parse_report.py");
  const bundledPython = path.join(root, ".tools", "python", "python.exe");
  const candidates = [];
  if (fs.existsSync(bundledPython)) candidates.push(bundledPython);
  if (process.env.SG_PYTHON) candidates.push(process.env.SG_PYTHON);
  candidates.push("python");
  const input = Buffer.from(body.base64, "base64");
  let lastError = null;
  for (const executable of candidates) {
    const result = spawnSync(executable, [script], {
      input,
      env: {
        ...process.env,
        PYTHONPATH: path.join(root, ".tools", "legacy-python") + path.delimiter + path.join(root, ".tools"),
        PYTHONIOENCODING: "utf-8",
      },
      timeout: 30000,
      maxBuffer: 1000000,
      windowsHide: true,
    });
    if (result.error) {
      lastError = result.error;
      if (result.error.code === "ENOENT") continue;
      break;
    }
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || "").toString().trim().slice(0, 200);
      lastError = Error("PDF parser unavailable" + (detail ? ": " + detail : ""));
      continue;
    }
    let value;
    try {
      value = JSON.parse(result.stdout.toString());
    } catch (error) {
      lastError = error;
      continue;
    }
    if (value && value.error) throw Error(value.error);
    if (value) return value;
    lastError = Error("PDF parser returned no data");
  }
  if (lastError && lastError.code !== "ENOENT") throw lastError;
  throw Error("PDF parser unavailable");
}

module.exports = parse;
